import { describe, expect, it, vi } from 'vitest';
import { CoalescedScheduler, type TimerAdapter } from '../../../src/core/concurrency';

class ManualTimer implements TimerAdapter {
  private handler: (() => void) | null = null;

  setTimeout(fn: () => void, _ms: number): unknown {
    this.handler = fn;
    return 1;
  }

  clearTimeout(_handle: unknown): void {
    this.handler = null;
  }

  fire(): void {
    const handler = this.handler;
    this.handler = null;
    handler?.();
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>(resolve => setTimeout(resolve, 0));
}

describe('CoalescedScheduler timer-path failures', () => {
  it('reports timer-driven task failures to onError instead of unhandled rejection', async () => {
    const timer = new ManualTimer();
    const onError = vi.fn();
    const scheduler = new CoalescedScheduler(
      async () => {
        throw new Error('boom');
      },
      { delayMs: 10, timer, onError },
    );

    scheduler.schedule();
    timer.fire();
    await flushMicrotasks();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toBeInstanceOf(Error);
    expect((onError.mock.calls[0]![0] as Error).message).toBe('boom');
  });

  it('swallows timer-driven failures without onError and stays usable', async () => {
    const timer = new ManualTimer();
    let runs = 0;
    const scheduler = new CoalescedScheduler(
      async () => {
        runs += 1;
        if (runs === 1) throw new Error('first run fails');
      },
      { delayMs: 10, timer },
    );

    scheduler.schedule();
    timer.fire();
    await flushMicrotasks();
    expect(runs).toBe(1);
    await expect(scheduler.flush()).resolves.toBeUndefined();

    scheduler.schedule();
    timer.fire();
    await flushMicrotasks();
    expect(runs).toBe(2);
  });

  it('still propagates failures to flush() callers', async () => {
    const timer = new ManualTimer();
    const scheduler = new CoalescedScheduler(
      async () => {
        throw new Error('flush boom');
      },
      { delayMs: 10, timer },
    );

    scheduler.schedule();
    await expect(scheduler.flush()).rejects.toThrow('flush boom');
  });
});
