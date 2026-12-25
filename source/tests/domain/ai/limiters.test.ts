import { describe, expect, it } from 'vitest';
import {
  PresetConcurrencyLimiter,
  PresetRateLimiter,
} from '@domain/ai';

describe('PresetRateLimiter', () => {
  it('allows up to rpm requests in window and sleeps until oldest expires', async () => {
    let now = 1_000;
    const sleeps: number[] = [];

    const limiter = new PresetRateLimiter({
      clock: { now: () => now },
      windowMs: 60_000,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    await limiter.acquire('preset-a', 2);
    now += 10_000;
    await limiter.acquire('preset-a', 2);
    expect(sleeps).toEqual([]);

    // 3rd request must wait 50_000ms for the t=1_000 entry to expire
    await limiter.acquire('preset-a', 2);
    expect(sleeps).toEqual([50_000]);

    // Independent keys do not block each other
    await limiter.acquire('preset-b', 1);
    expect(sleeps).toEqual([50_000]);
  });

  it('bypasses limiting when rpm <= 0', async () => {
    const sleeps: number[] = [];
    const limiter = new PresetRateLimiter({
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    for (let i = 0; i < 10; i += 1) {
      await limiter.acquire('preset-a', 0);
    }
    expect(sleeps).toEqual([]);
  });

  it('aborts promptly when signal is aborted while waiting', async () => {
    const controller = new AbortController();
    const limiter = new PresetRateLimiter({
      clock: { now: () => 1_000 },
      windowMs: 60_000,
      sleep: async (_ms, signal) => {
        await new Promise<void>((_, reject) => {
          signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
          controller.abort();
        });
      },
    });

    await limiter.acquire('preset-a', 1);
    await expect(limiter.acquire('preset-a', 1, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});

describe('PresetConcurrencyLimiter', () => {
  it('enforces maxConcurrency and wakes queued tasks in strict FIFO order', async () => {
    const limiter = new PresetConcurrencyLimiter();
    let inFlight = 0;
    let peakInFlight = 0;
    const startOrder: number[] = [];
    const resolvers: Array<() => void> = [];

    const launch = (id: number) =>
      limiter.run('preset-a', 2, async () => {
        startOrder.push(id);
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise<void>(resolve => {
          resolvers.push(() => {
            inFlight -= 1;
            resolve();
          });
        });
        return id;
      });

    const p1 = launch(1);
    const p2 = launch(2);
    const p3 = launch(3);
    const p4 = launch(4);

    // Yield microtasks so acquired tasks start
    await Promise.resolve();
    expect(inFlight).toBe(2);
    expect(startOrder).toEqual([1, 2]);
    expect(limiter.getQueueLength('preset-a')).toBe(2);

    // Release first slot -> task 3 starts next
    resolvers.shift()?.();
    await p1;
    await Promise.resolve();
    expect(startOrder).toEqual([1, 2, 3]);

    // Release second slot -> task 4 starts next
    resolvers.shift()?.();
    await p2;
    await Promise.resolve();
    expect(startOrder).toEqual([1, 2, 3, 4]);

    // Finish remaining tasks
    resolvers.shift()?.();
    resolvers.shift()?.();
    expect(await Promise.all([p3, p4])).toEqual([3, 4]);
    expect(peakInFlight).toBe(2);
    expect(limiter.getActiveCount('preset-a')).toBe(0);
    expect(limiter.getQueueLength('preset-a')).toBe(0);
  });

  it('releases slot when task throws', async () => {
    const limiter = new PresetConcurrencyLimiter();

    await expect(
      limiter.run('preset-a', 1, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(limiter.getActiveCount('preset-a')).toBe(0);

    const value = await limiter.run('preset-a', 1, async () => 42);
    expect(value).toBe(42);
  });

  it('removes aborted waiter from queue without stalling subsequent waiters', async () => {
    const limiter = new PresetConcurrencyLimiter();
    let releaseFirst!: () => void;

    const first = limiter.run('preset-a', 1, async () => {
      await new Promise<void>(resolve => {
        releaseFirst = resolve;
      });
      return 'first';
    });

    const controller = new AbortController();
    const abortedWaiter = limiter.run('preset-a', 1, async () => 'second', controller.signal);
    const third = limiter.run('preset-a', 1, async () => 'third');

    controller.abort();
    await expect(abortedWaiter).rejects.toMatchObject({ name: 'AbortError' });

    releaseFirst();
    expect(await first).toBe('first');
    expect(await third).toBe('third');
  });
});
