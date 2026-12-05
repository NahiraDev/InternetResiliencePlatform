/**
 * Production Linux route executor behind the canonical kernel capability boundary.
 *
 * This is the concrete data-plane executor for route mutations. It is registered
 * as a {@link KernelContract} on the {@link KernelRuntime} and invoked by
 * `RoutingEngine.applyPlan()` / `RoutingEngine.rollbackPlan()` through
 * `kernel.execute('routing', 'applyRoutePlan', plan)`.
 *
 * It is NOT a second transaction authority. The canonical
 * {@link PrivilegedMutationBoundary} in `@irp/resilience-runtime` owns the
 * prepare → snapshot → validate → policy → security → safety → apply → verify
 * → commit transaction machine. This executor is the concrete `apply` step
 * behind that boundary, reached only after the boundary has authorized the
 * mutation.
 *
 * Safety properties:
 *
 * - Uses `execFile`, never shell strings — no arbitrary command execution.
 * - Allowlist: only `ip route show`, `ip route add`, `ip route replace`,
 *   `ip route delete`.
 * - Structured arguments derived from the {@link RoutePlan}, not from caller
 *   input.
 * - Pre-mutation state is captured before any mutation, keyed by plan id, so
 *   rollback can restore the exact prior route.
 * - Execution failures propagate as structured errors, never as success.
 * - Missing snapshot on rollback fails explicitly; it never simulates success.
 *
 * In-memory snapshot is acceptable for Work Package 1. Durable crash recovery
 * belongs to Work Package 3.
 */

import { execFile } from 'node:child_process';
import { MemoryRouteJournal, type RouteJournal, type RouteJournalEntry } from './route-journal.js';
import { promisify } from 'node:util';
import type { RoutePlan, RoutingDestination } from '@irp/routing';

const execFileAsync = promisify(execFile);

export const IP_BINARY = 'ip';
export const DEFAULT_TIMEOUT_MS = 5_000;

/** Structured result of a single `ip route` command. */
export interface RouteCommandResult {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
}

export interface RouteExecutorOptions {
  /** Network namespace for isolated execution (testing). */
  readonly netns?: string;
  readonly timeoutMs?: number;
  /**
   * Journal that persists snapshots and rollback commands before the kernel is mutated.
   * Defaults to an in-memory journal, which cannot survive a crash; production composition
   * supplies a {@link FileRouteJournal}.
   */
  readonly journal?: RouteJournal;
  /** How long verified journal entries stay available for late rollback. Default 24 hours. */
  readonly verifiedRetentionMs?: number;
}

/** Outcome of reconciling the journal after a restart. */
export interface RouteRecoveryReport {
  readonly rolledBack: readonly string[];
  readonly failed: readonly { readonly planId: string; readonly error: string }[];
  readonly pruned: readonly string[];
  readonly corrupt: readonly string[];
}

/**
 * Pluggable command runner so unit tests can exercise the executor logic
 * without spawning real `ip` processes.
 */
export interface RouteCommandRunner {
  run(
    binary: string,
    args: readonly string[],
    options: { timeoutMs: number },
  ): Promise<RouteCommandResult>;
}

/** Real `execFile`-based runner used in production. */
export class ExecFileRouteCommandRunner implements RouteCommandRunner {
  async run(
    binary: string,
    args: readonly string[],
    options: { timeoutMs: number },
  ): Promise<RouteCommandResult> {
    try {
      const result = await execFileAsync(binary, [...args], {
        timeout: options.timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      return {
        command: binary,
        args,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: 0,
        timedOut: false,
      };
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
        code?: number | string;
        signal?: string;
        killed?: boolean;
      };
      const timedOut = failure.killed === true || failure.signal === 'SIGTERM';
      return {
        command: binary,
        args,
        stdout: failure.stdout ?? '',
        stderr: failure.stderr ?? failure.message ?? 'command failed',
        exitCode: typeof failure.code === 'number' ? failure.code : 1,
        timedOut,
      };
    }
  }
}

/** Captured pre-mutation route state for a single mutation target. */
export interface RouteSnapshot {
  readonly planId: string;
  readonly target: string;
  readonly table: string;
  readonly family: 'ipv4' | 'ipv6';
  readonly exists: boolean;
  /** Raw JSON array from `ip -j route show`, or empty if absent. */
  readonly rawRoutes: readonly unknown[];
  /** Reconstructed route command arguments to restore the prior state. */
  readonly restoreArgs: readonly string[];
  readonly capturedAt: string;
}

/** Outcome of an apply operation. */
export interface RouteApplyResult {
  readonly ok: boolean;
  readonly planId: string;
  readonly error?: string;
  readonly result?: RouteCommandResult;
}

/** Outcome of a rollback operation. */
export interface RouteRollbackResult {
  readonly ok: boolean;
  readonly planId: string;
  readonly error?: string;
  readonly result?: RouteCommandResult;
}

export class RouteExecutorError extends Error {
  readonly code: string;
  constructor(code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'RouteExecutorError';
    this.code = code;
  }
}

/**
 * iproute2 accepts `inet`/`inet6` for `-f`; the symbolic names `ipv4`/`ipv6` are rejected
 * with "invalid protocol family". Translate the canonical family to the tool's vocabulary.
 */
function ipFamilyArg(family: 'ipv4' | 'ipv6'): 'inet' | 'inet6' {
  return family === 'ipv6' ? 'inet6' : 'inet';
}

function familyFor(destination: RoutingDestination): 'ipv4' | 'ipv6' {
  if (destination.family === 'ipv4') return 'ipv4';
  if (destination.family === 'ipv6') return 'ipv6';
  const value = destination.value;
  return value.includes(':') ? 'ipv6' : 'ipv4';
}

function tableFor(plan: RoutePlan): string {
  const table = plan.selectedPath?.route.table;
  if (!table) return 'main';
  if (table.id === 'local' || table.kind === 'local') return 'local';
  return table.name || 'main';
}

/**
 * Derives the `ip route` target argument from the plan destination.
 *
 * - default → `default`
 * - CIDR → the CIDR
 * - single IP → `IP/prefix` (host route, /32 or /128)
 * - hostname/service/domain-profile → rejected (requires resolution first)
 */
function targetFor(plan: RoutePlan): string {
  const dest = plan.destination;
  if (dest.kind === 'default') return 'default';
  if (dest.kind === 'cidr') return dest.value;
  if (dest.kind === 'ip') {
    const prefix = dest.family === 'ipv6' ? 128 : 32;
    return `${dest.value}/${prefix}`;
  }
  throw new RouteExecutorError(
    'UNSUPPORTED_DESTINATION',
    `Cannot derive route target for destination kind '${dest.kind}': requires resolved IP/CIDR or default`,
    { kind: dest.kind, value: dest.value },
  );
}

/** Builds `ip route show` args for a target, optionally in a namespace. */
function showArgs(
  target: string,
  table: string,
  family: 'ipv4' | 'ipv6',
  options: RouteExecutorOptions,
): readonly string[] {
  const args: string[] = [];
  if (options.netns) args.push('-n', options.netns);
  args.push('-j', '-f', ipFamilyArg(family), 'route', 'show', 'table', table, target);
  return args;
}

/** Builds `ip route add/replace/del` args from a plan's selected path. */
function mutationArgs(
  action: 'add' | 'replace' | 'del',
  plan: RoutePlan,
  target: string,
  table: string,
  family: 'ipv4' | 'ipv6',
  options: RouteExecutorOptions,
): readonly string[] {
  const route = plan.selectedPath?.route;
  if (!route) throw new RouteExecutorError('NO_SELECTED_PATH', 'Plan has no selected path');
  const args: string[] = [];
  if (options.netns) args.push('-n', options.netns);
  args.push('-f', ipFamilyArg(family), 'route', action, target);
  if (route.gateway) args.push('via', route.gateway);
  if (route.interfaceName) args.push('dev', route.interfaceName);
  if (route.metric && route.metric !== 0) args.push('metric', String(route.metric));
  const kernelProtocol = kernelProtocolOf(route);
  if (kernelProtocol !== undefined) args.push('proto', kernelProtocol);
  if (table !== 'main') args.push('table', table);
  return args;
}

/**
 * The kernel route protocol a plan asks the route to be tagged with, when it asks for one.
 *
 * Tagging marks a route as IRP's own, so that later code (and an operator reading `ip route`)
 * can tell it from a route the network manager or the operator installed. A plan without the tag
 * is applied exactly as before.
 */
export function kernelProtocolOf(route: { readonly metadata?: Record<string, unknown> }): string | undefined {
  const value = route.metadata?.kernelProtocol;
  return typeof value === 'string' && /^[0-9]{1,3}$/.test(value) ? value : undefined;
}

/** Whether a raw `ip -j route` entry sits at the route key (prefix, table, metric) of a plan. */
function atMetric(raw: unknown, metric: number): boolean {
  if (typeof raw !== 'object' || raw === null) return false;
  const value = (raw as Record<string, unknown>).metric;
  return (typeof value === 'number' ? value : 0) === metric;
}

/**
 * Checks whether a captured raw route entry can be exactly replayed via
 * `ip route replace`. Rejects unsupported route shapes that the executor
 * cannot restore deterministically.
 *
 * Supported: dst, gateway, dev, metric, src, scope, proto.
 * Unsupported (causes rejection): multipath, onlink, mtu, advmss,
 * hoplimit, flow, and any other iproute2 attributes we don't replay.
 */
function canRestoreRoute(raw: Record<string, unknown>): boolean {
  // Multipath routes cannot be replayed exactly.
  if (raw.multipath !== undefined) return false;
  // onlink routes require special handling we don't support.
  if (raw.onlink !== undefined) return false;
  // MTU/advmss/hoplimit/flow are route attributes we don't replay.
  if (raw.mtu !== undefined) return false;
  if (raw.advmss !== undefined) return false;
  if (raw.hoplimit !== undefined) return false;
  if (raw.flow !== undefined) return false;
  // prefsrc is handled via 'src' in restoreArgsFromRoute, but if it's
  // present without a matching src field, we can't restore it.
  if (raw.prefsrc !== undefined && raw.src === undefined) return false;
 return true;
}

/**
 * Reconstructs `ip route replace` arguments from a captured raw route entry,
 * so rollback can restore the exact prior state.
 */
function restoreArgsFromRoute(
  raw: Record<string, unknown>,
  table: string,
  family: 'ipv4' | 'ipv6',
  options: RouteExecutorOptions,
): readonly string[] | undefined {
  const dst = typeof raw.dst === 'string' ? raw.dst : undefined;
  if (!dst) return undefined;
  const args: string[] = [];
  if (options.netns) args.push('-n', options.netns);
  args.push('-f', ipFamilyArg(family), 'route', 'replace', dst);
  if (typeof raw.gateway === 'string') args.push('via', raw.gateway);
  if (typeof raw.dev === 'string') args.push('dev', raw.dev);
  if (typeof raw.metric === 'number') args.push('metric', String(raw.metric));
  if (typeof raw.src === 'string') args.push('src', raw.src);
  if (typeof raw.scope === 'string') args.push('scope', raw.scope);
  // iproute2's JSON names the field `protocol`; without it a restored route would lose the tag
  // (`proto dhcp`, or IRP's own) it had before the change.
  const protocol = typeof raw.protocol === 'string' ? raw.protocol : raw.proto;
  if (typeof protocol === 'string') args.push('proto', protocol);
  if (table !== 'main') args.push('table', table);
  return args;
}

/**
 * Production Linux route executor.
 *
 * Registered as a {@link KernelContract} namespace `routing` on the
 * {@link KernelRuntime}. It is the concrete `apply`/`rollback` step behind the
 * canonical mutation boundary — it owns no policy, safety, or transaction
 * authority of its own.
 */
export class LinuxRouteExecutor {
  private readonly snapshots = new Map<string, RouteSnapshot>();
  private readonly journal: RouteJournal;
  private readonly journalEntries = new Map<string, RouteJournalEntry>();

  constructor(
    private readonly runner: RouteCommandRunner = new ExecFileRouteCommandRunner(),
    private readonly options: RouteExecutorOptions = {},
  ) {
    this.journal = options.journal ?? new MemoryRouteJournal();
    // Rehydrate so a plan applied before a restart can still be rolled back by id.
    for (const entry of this.journal.list().entries) {
      this.snapshots.set(entry.planId, entry.snapshot);
      this.journalEntries.set(entry.planId, entry);
    }
  }

  /**
   * The ordered commands that return the host to its pre-mutation state.
   *
   * `ip route replace` identifies a route by prefix, table and metric. When the planned route
   * has a different metric than the one it displaced, the apply step *adds* a second route and
   * replaying the original only adds the original back, so the applied route must also be
   * deleted. When the keys are equal the replace already overwrote it, and deleting afterwards
   * would remove the restored route, so only the restore runs.
   */
  private rollbackCommandsFor(plan: RoutePlan, snapshot: RouteSnapshot): readonly (readonly string[])[] {
    const target = targetFor(plan);
    const table = tableFor(plan);
    const family = familyFor(plan.destination);
    const deleteApplied = mutationArgs('del', plan, target, table, family, this.options);
    if (!snapshot.exists) return [deleteApplied];
    if (snapshot.restoreArgs.length === 0) return [];
    const original = snapshot.rawRoutes[0] as Record<string, unknown> | undefined;
    const originalMetric = typeof original?.metric === 'number' ? original.metric : 0;
    const appliedMetric = plan.selectedPath?.route.metric ?? 0;
    return originalMetric === appliedMetric
      ? [snapshot.restoreArgs]
      : [snapshot.restoreArgs, deleteApplied];
  }

  private async runRollback(
    commands: readonly (readonly string[])[],
    ignoreAbsent: boolean,
  ): Promise<{ ok: boolean; error?: string; result?: RouteCommandResult }> {
    let last: RouteCommandResult | undefined;
    for (const args of commands) {
      const result = await this.runner.run(IP_BINARY, args, {
        timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
      last = result;
      const absent = ignoreAbsent && result.exitCode !== 0 && /No such process|not found/i.test(result.stderr);
      if (result.exitCode !== 0 && !absent) {
        return {
          ok: false,
          error: `ip ${args.join(' ')} failed (exit ${result.exitCode}): ${result.stderr || 'unknown error'}`,
          result,
        };
      }
    }
    return last ? { ok: true, result: last } : { ok: true };
  }

  private persist(entry: RouteJournalEntry): void {
    this.journal.write(entry);
    this.journalEntries.set(entry.planId, entry);
  }

  private forget(planId: string): void {
    this.journal.remove(planId);
    this.journalEntries.delete(planId);
    this.snapshots.delete(planId);
  }

  /**
   * Captures pre-mutation route state for a plan. Called before any mutation.
   */
  async captureSnapshot(plan: RoutePlan): Promise<RouteSnapshot> {
    const target = targetFor(plan);
    const table = tableFor(plan);
    const family = familyFor(plan.destination);
    const args = showArgs(target, table, family, this.options);
    const result = await this.runner.run(IP_BINARY, args, {
      timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });

    if (result.exitCode !== 0) {
      throw new RouteExecutorError(
        'SNAPSHOT_FAILED',
        `Failed to capture route snapshot: ${result.stderr || 'unknown error'}`,
        { target, table, family, exitCode: result.exitCode },
      );
    }

    let rawRoutes: readonly unknown[];
    try {
      const parsed = JSON.parse(result.stdout);
      rawRoutes = Array.isArray(parsed) ? parsed : [];
    } catch {
      // Non-JSON output means no route matched (some `ip` versions emit empty).
      rawRoutes = [];
    }
    // `ip route replace` identifies a route by prefix, table and metric, so when several routes
    // share the prefix (two uplinks' default routes, for instance) only the one at the planned
    // metric can be displaced by the apply. The others are neither touched nor part of what a
    // rollback has to restore; without this a host with two default routes could never be changed.
    if (rawRoutes.length > 1) {
      const plannedMetric = plan.selectedPath?.route.metric ?? 0;
      rawRoutes = rawRoutes.filter((entry) => atMetric(entry, plannedMetric));
    }

    const exists = rawRoutes.length > 0;
    // Check if the captured route can be exactly replayed for rollback.
    // If not, we set restoreArgs to empty so applyRoutePlan will reject
    // before mutation.
    const singleRestorable =
      exists &&
      rawRoutes.length === 1 &&
      typeof rawRoutes[0] === 'object' &&
      rawRoutes[0] !== null &&
      canRestoreRoute(rawRoutes[0] as Record<string, unknown>);
    const restoreArgs = singleRestorable
      ? restoreArgsFromRoute(
          rawRoutes[0] as Record<string, unknown>,
          table,
          family,
          this.options,
        )
      : undefined;

    // If multiple routes exist and we cannot replay them exactly, we still
    // capture the raw state for diagnostics, but rollback will refuse to
    // simulate restoration.
    const snapshot: RouteSnapshot = {
      planId: plan.id,
      target,
      table,
      family,
      exists,
      rawRoutes,
      restoreArgs: restoreArgs ?? [],
      capturedAt: new Date().toISOString(),
    };

    this.snapshots.set(plan.id, snapshot);
    return snapshot;
  }

  /**
   * Validates a plan before mutation. Rejects invalid plans before any
   * `ip route` command is run.
   */
  validatePlan(plan: RoutePlan): void {
    if (!plan.selectedPath) {
      throw new RouteExecutorError('NO_SELECTED_PATH', 'Plan has no selected path');
    }
    if (plan.dryRun) {
      throw new RouteExecutorError('DRY_RUN', 'Cannot apply a dry-run plan');
    }
    const dest = plan.destination;
    if (
      dest.kind === 'hostname' ||
      dest.kind === 'service' ||
      dest.kind === 'domain-profile' ||
      dest.kind === 'network-segment'
    ) {
      throw new RouteExecutorError(
        'UNSUPPORTED_DESTINATION',
        `Destination kind '${dest.kind}' requires resolution to IP/CIDR before route mutation`,
        { kind: dest.kind },
      );
    }
    const table = tableFor(plan);
    if (table === 'local') {
      throw new RouteExecutorError(
        'LOCAL_TABLE',
        'Mutation of the local routing table is not supported',
        { table },
      );
    }
  }

  /**
   * Applies a route plan via `ip route replace`. Returns a structured result;
   * never throws on `ip` failure — the error is in the result.
   */
  async applyRoutePlan(plan: RoutePlan): Promise<RouteApplyResult> {
    try {
      this.validatePlan(plan);
      const snapshot = await this.captureSnapshot(plan);

      // If pre-state has multiple routes and we cannot replay them exactly,
      // reject before mutation rather than making rollback impossible.
      if (snapshot.exists && snapshot.restoreArgs.length === 0) {
        return {
          ok: false,
          planId: plan.id,
          error: `Pre-mutation state for ${snapshot.target} captured ${snapshot.rawRoutes.length} prior routes; cannot guarantee exact rollback — mutation rejected`,
        };
      }

      // A tagged plan may replace a route at its key only if that route carries the same tag: a
      // route the network manager or the operator installed is never overwritten.
      const wantedProtocol = plan.selectedPath ? kernelProtocolOf(plan.selectedPath.route) : undefined;
      if (wantedProtocol !== undefined && snapshot.exists) {
        const existing = snapshot.rawRoutes[0] as Record<string, unknown> | undefined;
        const atKey = Number(existing?.metric ?? 0) === (plan.selectedPath?.route.metric ?? 0);
        if (atKey && existing?.protocol !== wantedProtocol) {
          return {
            ok: false,
            planId: plan.id,
            error: `a route that IRP did not install already occupies ${snapshot.target} at metric ${String(plan.selectedPath?.route.metric ?? 0)}; it was left untouched`,
          };
        }
      }

      const target = targetFor(plan);
      const table = tableFor(plan);
      const family = familyFor(plan.destination);
      const args = mutationArgs('replace', plan, target, table, family, this.options);
      // Persist the undo command before touching the kernel: if the process dies after the
      // replace, the next start can still restore the prior route.
      const rollbackCommands = this.rollbackCommandsFor(plan, snapshot);
      this.persist({
        schemaVersion: 1,
        planId: plan.id,
        state: 'applying',
        snapshot,
        rollbackCommands,
        updatedAt: new Date().toISOString(),
      });
      const result = await this.runner.run(IP_BINARY, args, {
        timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
      if (result.exitCode !== 0) {
        // `ip route replace` is atomic: a failure leaves the prior route untouched.
        this.forget(plan.id);
        return {
          ok: false,
          planId: plan.id,
          error: `ip route replace failed (exit ${result.exitCode}): ${result.stderr || result.stdout || 'unknown error'}`,
          result,
        };
      }
      return { ok: true, planId: plan.id, result };
    } catch (error) {
      if (error instanceof RouteExecutorError) {
        return { ok: false, planId: plan.id, error: error.message };
      }
      return {
        ok: false,
        planId: plan.id,
        error: error instanceof Error ? error.message : 'apply failed',
      };
    }
  }

  /**
   * Rolls back a previously applied plan using the captured snapshot.
   * If no snapshot exists, fails explicitly — never simulates success.
   */
  async rollbackRoutePlan(plan: RoutePlan): Promise<RouteRollbackResult> {
    const snapshot = this.snapshots.get(plan.id);
    if (!snapshot) {
      return {
        ok: false,
        planId: plan.id,
        error: `No snapshot captured for plan ${plan.id}; cannot roll back`,
      };
    }
    try {
      if (snapshot.exists && snapshot.restoreArgs.length === 0) {
        // Multiple prior routes or unparseable state: refuse to fake a rollback.
        return {
          ok: false,
          planId: plan.id,
          error: `Snapshot for plan ${plan.id} captured ${snapshot.rawRoutes.length} prior routes; cannot replay exactly — manual intervention required`,
        };
      }
      const commands =
        this.journalEntries.get(plan.id)?.rollbackCommands ?? this.rollbackCommandsFor(plan, snapshot);
      const outcome = await this.runRollback(commands, false);
      if (!outcome.ok) {
        return {
          ok: false,
          planId: plan.id,
          error: outcome.error ?? 'rollback failed',
          ...(outcome.result ? { result: outcome.result } : {}),
        };
      }
      this.forget(plan.id);
      return { ok: true, planId: plan.id, ...(outcome.result ? { result: outcome.result } : {}) };
    } catch (error) {
      return {
        ok: false,
        planId: plan.id,
        error: error instanceof Error ? error.message : 'rollback failed',
      };
    }
  }

  /**
   * Verifies that the route for a plan's target exists in the desired state.
   * Used as the verification step after apply.
   */
  async verifyRoutePlan(plan: RoutePlan): Promise<boolean> {
    const target = targetFor(plan);
    const table = tableFor(plan);
    const family = familyFor(plan.destination);
    const args = showArgs(target, table, family, this.options);
    const result = await this.runner.run(IP_BINARY, args, {
      timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) return false;
    let routes: unknown;
    try {
      routes = JSON.parse(result.stdout);
    } catch {
      return false;
    }
    if (!Array.isArray(routes) || routes.length === 0) return false;
    // A route merely existing is not enough: a pre-existing route to the same prefix through a
    // different gateway or device would otherwise be reported as a successful change.
    const wanted = plan.selectedPath?.route;
    const matches = routes.some((entry) => {
      if (typeof entry !== 'object' || entry === null) return false;
      const r = entry as Record<string, unknown>;
      if (wanted?.gateway && r.gateway !== wanted.gateway) return false;
      if (wanted?.interfaceName && r.dev !== wanted.interfaceName) return false;
      // Another uplink's route to the same prefix is not this change.
      if (wanted?.metric && r.metric !== wanted.metric) return false;
      const wantedProtocol = wanted ? kernelProtocolOf(wanted) : undefined;
      if (wantedProtocol !== undefined && r.protocol !== wantedProtocol) return false;
      return true;
    });
    if (matches) {
      const entry = this.journalEntries.get(plan.id);
      if (entry && entry.state !== 'verified') {
        this.persist({ ...entry, state: 'verified', updatedAt: new Date().toISOString() });
      }
    }
    return matches;
  }

  /**
   * Marks an applied plan as confirmed good. Called by the canonical chain only after the
   * destination itself has been verified, so a crash before that point still rolls the change back
   * on restart, while a confirmed change survives it.
   */
  async confirmRoutePlan(plan: RoutePlan): Promise<{ ok: boolean; planId: string; error?: string }> {
    const entry = this.journalEntries.get(plan.id);
    if (!entry) {
      return { ok: false, planId: plan.id, error: `No journal entry for plan ${plan.id}; cannot confirm` };
    }
    if (entry.state !== 'verified') {
      this.persist({ ...entry, state: 'verified', updatedAt: new Date().toISOString() });
    }
    return { ok: true, planId: plan.id };
  }

  /**
   * Reconciles the journal after a restart. Mutations that were issued but never verified are
   * undone with the rollback command recorded before they ran; verified entries older than the
   * retention window are pruned. Failures are reported, never swallowed, and the entry is kept
   * so the next start retries.
   */
  async recoverInterrupted(
    now: () => number = Date.now,
    /** Plan ids whose snapshot is still needed (an established gateway): never pruned. */
    retain: ReadonlySet<string> = new Set(),
  ): Promise<RouteRecoveryReport> {
    const { entries, corrupt } = this.journal.list();
    const rolledBack: string[] = [];
    const failed: { planId: string; error: string }[] = [];
    const pruned: string[] = [];
    const retention = this.options.verifiedRetentionMs ?? 24 * 60 * 60 * 1000;
    for (const entry of entries) {
      if (entry.state === 'verified') {
        if (!retain.has(entry.planId) && now() - Date.parse(entry.updatedAt) > retention) {
          this.forget(entry.planId);
          pruned.push(entry.planId);
        }
        continue;
      }
      if (entry.rollbackCommands.length === 0) {
        failed.push({ planId: entry.planId, error: 'journal entry has no rollback command' });
        continue;
      }
      // Deleting a route that is already gone means that step never took effect.
      const outcome = await this.runRollback(entry.rollbackCommands, true);
      if (outcome.ok) {
        this.forget(entry.planId);
        rolledBack.push(entry.planId);
      } else {
        failed.push({ planId: entry.planId, error: outcome.error ?? 'rollback failed' });
      }
    }
    return { rolledBack, failed, pruned, corrupt };
  }

  /** Clears all captured snapshots (for testing). */
  clearSnapshots(): void {
    this.snapshots.clear();
  }

  getSnapshot(planId: string): RouteSnapshot | undefined {
    return this.snapshots.get(planId);
  }
}
