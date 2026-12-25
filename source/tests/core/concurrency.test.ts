import { describe, expect, it, vi } from 'vitest';
import {
  CoalescedScheduler,
  EpochGuard,
  KeyedAsyncQueue,
  StaleEpochError,
  mapWithBoundedConcurrency,
  type TimerAdapter,
} from '../../src/core/concurrency';

describe('EpochGuard', () => {
  it('starts at 0 (or provided initial), advances monotonically, and guards stale tokens', () => {
    const guard = new EpochGuard();
    expect(guard.current()).toBe(0);
    const t0 = guard.current();
    expect(guard.isCurrent(t0)).toBe(true);
    expect(() => guard.assertCurrent(t0)).not.toThrow();

    const t1 = guard.advance();
    expect(t1).toBe(1);
    expect(guard.isCurrent(t0)).toBe(false);
    expect(guard.isCurrent(t1)).toBe(true);

    expect(() => guard.assertCurrent(t0)).toThrow(StaleEpochError);
    try {
      guard.assertCurrent(t0, 'chat switched');
    } catch (err) {
      expect(err).toBeInstanceOf(StaleEpochError);
      const stale = err as StaleEpochError;
      expect(stale.expected).toBe(0);
      expect(stale.actual).toBe(1);
      expect(stale.message).toBe('chat switched');
    }

    const custom = new EpochGuard(42);
    expect(custom.current()).toBe(42);
    expect(custom.advance()).toBe(43);
  });
});

describe('KeyedAsyncQueue', () => {
  it('serializes tasks per key in FIFO order and runs distinct keys concurrently', async () => {
    const queue = new KeyedAsyncQueue();
    const order: string[] = [];

    let releaseA1!: () => void;
    const a1Gate = new Promise<void>(r => {
      releaseA1 = r;
    });

    const pA1 = queue.enqueue('a', async () => {
      order.push('a1-start');
      await a1Gate;
      order.push('a1-end');
      return 1;
    });

    const pA2 = queue.enqueue('a', async () => {
      order.push('a2-start');
      return 2;
    });

    const pB1 = queue.enqueue('b', async () => {
      order.push('b1');
      return 'b';
    });

    expect(queue.pendingCount('a')).toBe(1);
    // Allow microtasks to kick off a1 and b1
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toContain('a1-start');
    expect(order).toContain('b1');
    expect(order).not.toContain('a2-start');

    releaseA1();
    const results = await Promise.all([pA1, pA2, pB1]);
    expect(results).toEqual([1, 2, 'b']);
    expect(order.indexOf('a1-end')).toBeLessThan(order.indexOf('a2-start'));
    await queue.drainAll();
    expect(queue.pendingCount('a')).toBe(0);
  });

  it('cancels queued tasks before execution begins via AbortSignal', async () => {
    const queue = new KeyedAsyncQueue();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(r => {
      releaseFirst = r;
    });

    const executed: string[] = [];
    const p1 = queue.enqueue('k', async () => {
      executed.push('first');
      await firstGate;
    });

    const ac = new AbortController();
    const p2 = queue.enqueue(
      'k',
      async () => {
        executed.push('second');
      },
      ac.signal,
    );

    const p3 = queue.enqueue('k', async () => {
      executed.push('third');
      return 'ok';
    });

    ac.abort(new Error('cancelled-before-start'));
    await expect(p2).rejects.toThrow('cancelled-before-start');

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await expect(queue.enqueue('k', () => 123, alreadyAborted.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });

    releaseFirst();
    await p1;
    expect(await p3).toBe('ok');
    expect(executed).toEqual(['first', 'third']);
  });
});

describe('CoalescedScheduler', () => {
  function createFakeClockAndTimer() {
    let now = 1000;
    let nextId = 1;
    const scheduled = new Map<number, { fireAt: number; fn: () => void }>();

    const timer: TimerAdapter = {
      setTimeout: (fn, ms) => {
        const id = nextId++;
        scheduled.set(id, { fireAt: now + ms, fn });
        return id;
      },
      clearTimeout: (handle) => {
        scheduled.delete(handle as number);
      },
    };

    const advance = (ms: number) => {
      now += ms;
      const due = [...scheduled.entries()]
        .filter(([, entry]) => entry.fireAt <= now)
        .sort((a, b) => a[1].fireAt - b[1].fireAt);
      for (const [id, entry] of due) {
        if (scheduled.delete(id)) {
          entry.fn();
        }
      }
    };

    return {
      clock: { now: () => now },
      timer,
      advance,
      pendingTimers: () => scheduled.size,
    };
  }

  it('coalesces rapid schedules and respects maxWaitMs ceiling', async () => {
    const fake = createFakeClockAndTimer();
    const calls: number[] = [];
    const scheduler = new CoalescedScheduler(
      () => {
        calls.push(fake.clock.now());
      },
      { delayMs: 50, maxWaitMs: 120, timer: fake.timer, clock: fake.clock },
    );

    scheduler.schedule(); // t=1000, fires at 1050
    fake.advance(40); // t=1040
    scheduler.schedule(); // fires at 1090
    fake.advance(40); // t=1080
    scheduler.schedule(); // remaining maxWait = 40, fires at 1120
    expect(calls).toEqual([]);

    fake.advance(39); // t=1119
    expect(calls).toEqual([]);
    fake.advance(1); // t=1120
    expect(calls).toEqual([1120]);
    expect(scheduler.isPending).toBe(false);
  });

  it('supports flush() and cancel()', async () => {
    const fake = createFakeClockAndTimer();
    const task = vi.fn(async () => {});
    const scheduler = new CoalescedScheduler(task, {
      delayMs: 100,
      timer: fake.timer,
      clock: fake.clock,
    });

    scheduler.schedule();
    scheduler.cancel();
    fake.advance(500);
    expect(task).not.toHaveBeenCalled();

    scheduler.schedule();
    await scheduler.flush();
    expect(task).toHaveBeenCalledTimes(1);
    expect(fake.pendingTimers()).toBe(0);
  });
});

describe('mapWithBoundedConcurrency', () => {
  it('preserves output order and never exceeds concurrency limit', async () => {
    let active = 0;
    let peak = 0;
    const delays = [40, 10, 30, 5, 20, 15];

    const output = await mapWithBoundedConcurrency(delays, 2, async (delay, idx) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, delay));
      active -= 1;
      return `${idx}:${delay}`;
    });

    expect(peak).toBeLessThanOrEqual(2);
    expect(output).toEqual(['0:40', '1:10', '2:30', '3:5', '4:20', '5:15']);
  });

  it('returns empty array for empty input and rejects on abort', async () => {
    expect(await mapWithBoundedConcurrency([], 4, x => x)).toEqual([]);

    const ac = new AbortController();
    const promise = mapWithBoundedConcurrency([1, 2, 3, 4], 1, async item => {
      await new Promise(r => setTimeout(r, 30));
      if (item === 1) ac.abort(new Error('stopped'));
      return item;
    }, ac.signal);

    await expect(promise).rejects.toThrow('stopped');
  });
});
