import type { RuntimeMode } from './domain/types.js';
import type { ResilienceRuntime } from './runtime.js';

export interface RuntimeSchedulerConfig {
  enabled: boolean;
  mode: RuntimeMode;
  cycleIntervalMs: number;
  maxConcurrentCycles: number;
  cooldownMs: number;
  executionBudgetMs: number;
}

export class RuntimeScheduler {
  private timer: NodeJS.Timeout | undefined;
  private active = 0;
  private lastRun = 0;
  private started = false;
  private stopped = false;
  /** Cycles that ran to completion (not merely attempted); wake() keys off this. */
  private completedTotal = 0;
  runsTotal = 0;
  skippedTotal = 0;
  overlapPreventedTotal = 0;
  failedTotal = 0;
  lastFailure: string | undefined;

  constructor(
    private readonly runtime: Pick<ResilienceRuntime, 'cycle'>,
    readonly config: RuntimeSchedulerConfig,
  ) {}

  start() {
    if (!this.config.enabled || this.timer) return;
    this.started = true;
    this.stopped = false;
    this.timer = setInterval(() => void this.runOnce(), this.config.cycleIntervalMs);
  }

  async runOnce() {
    // A stopped scheduler never starts cycles. (A never-started disabled scheduler is
    // still callable for one-shot operator cycles via runOnce/wake by design; `wake`
    // applies the stricter gate below.)
    if (this.stopped) {
      this.skippedTotal++;
      return;
    }
    const now = Date.now();
    if (this.active >= this.config.maxConcurrentCycles) {
      this.overlapPreventedTotal++;
      this.skippedTotal++;
      return;
    }
    if (now - this.lastRun < this.config.cooldownMs) {
      this.skippedTotal++;
      return;
    }
    this.active++;
    this.lastRun = now;
    try {
      this.runsTotal++;
      const budgetMs = Math.max(1, this.config.executionBudgetMs);
      // The runtime validates this deadline before every mutation via its
      // canonical validation and safety kernel.  Racing the cycle against a
      // timer used to mark a still-running cycle as finished, which allowed a
      // second scheduler tick to contend with it and hid the actual outcome.
      // Keep the scheduler active until the canonical runtime has completed.
      await this.runtime.cycle({
        mode: this.config.mode,
        deadline: new Date(now + budgetMs).toISOString(),
      });
      this.completedTotal++;
      this.lastFailure = undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.skippedTotal++;
      if (message === 'runtime cycle already active') {
        // Another caller (e.g. an operator-requested cycle) holds the runtime: that is overlap
        // prevention working, not a scheduler failure.
        this.overlapPreventedTotal++;
      } else {
        this.failedTotal++;
        this.lastFailure = message;
      }
    } finally {
      this.active--;
    }
  }

  /**
   * Wakes the scheduler for a time-critical signal (e.g. an uplink going down): starts a
   * cycle now, retrying boundedly while a cycle is active or the cooldown has not elapsed,
   * instead of losing the wake. Resolves true only when a cycle actually completed.
   *
   * Gated on the scheduler lifecycle: a disabled or never-started scheduler refuses the
   * wake immediately (event-driven cycles must not bypass the operator's enable choice),
   * and stop() cancels a pending retry so no cycle can start after shutdown drain began.
   */
  async wake(maxWaitMs = 10_000): Promise<boolean> {
    if (!this.config.enabled || !this.started || this.stopped) return false;
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      const completedBefore = this.completedTotal;
      await this.runOnce();
      if (this.completedTotal > completedBefore) return true;
      if (this.stopped || Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (this.stopped) return false;
    }
  }

  /** Resolves once no scheduled cycle is running (or false after `timeoutMs`). */
  async whenIdle(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.active > 0) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return true;
  }

  stop() {
    this.stopped = true;
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  status() {
    return {
      enabled: this.config.enabled,
      active: this.active,
      runsTotal: this.runsTotal,
      skippedTotal: this.skippedTotal,
      overlapPreventedTotal: this.overlapPreventedTotal,
      failedTotal: this.failedTotal,
      ...(this.lastFailure === undefined ? {} : { lastFailure: this.lastFailure }),
    };
  }
}
