import { describe, expect, it, vi } from 'vitest';
import { RuntimeScheduler } from '../src/scheduler.js';

const config = {
  enabled: true,
  mode: 'safe' as const,
  cycleIntervalMs: 1_000,
  maxConcurrentCycles: 1,
  cooldownMs: 0,
  executionBudgetMs: 250,
};

describe('RuntimeScheduler', () => {
  it('wake() retries through cooldown until a cycle actually completes', async () => {
    vi.useFakeTimers();
    try {
      const cycle = vi.fn().mockResolvedValue({});
      const scheduler = new RuntimeScheduler({ cycle } as never, {
        ...config,
        cycleIntervalMs: 60_000,
        cooldownMs: 400,
      });
      scheduler.start();
      await scheduler.runOnce();
      expect(scheduler.status().runsTotal).toBe(1);

      // Immediately after a run, the cooldown would skip a plain runOnce; wake() must
      // retry boundedly instead of losing the signal.
      const waking = scheduler.wake(3_000);
      await vi.advanceTimersByTimeAsync(500);
      await expect(waking).resolves.toBe(true);
      expect(scheduler.status().runsTotal).toBe(2);
      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('wake() gives up boundedly when a cycle stays active', async () => {
    const cycle = vi.fn(() => new Promise<void>(() => undefined));
    const scheduler = new RuntimeScheduler({ cycle } as never, {
      ...config,
      cycleIntervalMs: 60_000,
    });
    scheduler.start();
    const running = scheduler.runOnce();
    void running;
    await expect(scheduler.wake(300)).resolves.toBe(false);
    expect(cycle).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('wake() refuses when disabled, never started, or stopped', async () => {
    const cycle = vi.fn().mockResolvedValue({});
    const disabled = new RuntimeScheduler({ cycle } as never, { ...config, enabled: false });
    await expect(disabled.wake(100)).resolves.toBe(false);

    const neverStarted = new RuntimeScheduler({ cycle } as never, config);
    await expect(neverStarted.wake(100)).resolves.toBe(false);

    const stopped = new RuntimeScheduler({ cycle } as never, {
      ...config,
      cycleIntervalMs: 60_000,
    });
    stopped.start();
    stopped.stop();
    await expect(stopped.wake(100)).resolves.toBe(false);
    expect(cycle).not.toHaveBeenCalled();
  });

  it('stop() cancels a pending wake retry so no cycle starts after drain', async () => {
    vi.useFakeTimers();
    try {
      const cycle = vi.fn().mockResolvedValue({});
      const scheduler = new RuntimeScheduler({ cycle } as never, {
        ...config,
        cycleIntervalMs: 60_000,
        cooldownMs: 5_000,
      });
      scheduler.start();
      await scheduler.runOnce();
      expect(cycle).toHaveBeenCalledTimes(1);
      const waking = scheduler.wake(10_000);
      scheduler.stop();
      await vi.advanceTimersByTimeAsync(6_000);
      await expect(waking).resolves.toBe(false);
      expect(cycle).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it('passes its execution budget to the canonical runtime as a mutation deadline', async () => {
    const cycle = vi.fn().mockResolvedValue({});
    const scheduler = new RuntimeScheduler({ cycle } as never, config);
    const before = Date.now();

    await scheduler.runOnce();

    expect(cycle).toHaveBeenCalledTimes(1);
    const input = cycle.mock.calls[0]?.[0];
    expect(input.mode).toBe('safe');
    const deadline = Date.parse(input.deadline);
    expect(deadline).toBeGreaterThanOrEqual(before + config.executionBudgetMs - 25);
    expect(deadline).toBeLessThanOrEqual(Date.now() + config.executionBudgetMs + 25);
    expect(scheduler.status()).toMatchObject({
      active: 0,
      runsTotal: 1,
      failedTotal: 0,
    });
  });

  it('keeps the scheduler active until a slow canonical cycle settles', async () => {
    let settle!: () => void;
    const cycle = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    const scheduler = new RuntimeScheduler({ cycle } as never, {
      ...config,
      executionBudgetMs: 1,
    });

    const running = scheduler.runOnce();
    await vi.waitFor(() => expect(cycle).toHaveBeenCalledTimes(1));
    await scheduler.runOnce();
    expect(scheduler.status()).toMatchObject({
      active: 1,
      overlapPreventedTotal: 1,
      skippedTotal: 1,
    });

    settle();
    await running;
    expect(scheduler.status().active).toBe(0);
  });

  it('retains canonical runtime failures in scheduler status', async () => {
    const scheduler = new RuntimeScheduler(
      { cycle: vi.fn().mockRejectedValue(new Error('verification failed')) } as never,
      config,
    );

    await scheduler.runOnce();

    expect(scheduler.status()).toMatchObject({
      active: 0,
      failedTotal: 1,
      skippedTotal: 1,
      lastFailure: 'verification failed',
    });
  });
});
