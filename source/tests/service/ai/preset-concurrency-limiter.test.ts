import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  acquirePresetConcurrencySlot_ACU,
  normalizePresetMaxConcurrency_ACU,
  resetPresetConcurrencyLimiter_ACU,
  withPresetConcurrencyLimit_ACU,
} from '../../../src/service/ai/preset-concurrency-limiter';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('preset-concurrency-limiter · 预设级并发限制', () => {
  beforeEach(() => {
    resetPresetConcurrencyLimiter_ACU();
  });

  it('normalizePresetMaxConcurrency_ACU：仅正整数生效，留空或非法值视为不限制', () => {
    expect(normalizePresetMaxConcurrency_ACU(1)).toBe(1);
    expect(normalizePresetMaxConcurrency_ACU(5)).toBe(5);
    expect(normalizePresetMaxConcurrency_ACU('3')).toBe(3);
    expect(normalizePresetMaxConcurrency_ACU(2.9)).toBe(2);
    expect(normalizePresetMaxConcurrency_ACU('')).toBeUndefined();
    expect(normalizePresetMaxConcurrency_ACU('   ')).toBeUndefined();
    expect(normalizePresetMaxConcurrency_ACU(undefined)).toBeUndefined();
    expect(normalizePresetMaxConcurrency_ACU(null)).toBeUndefined();
    expect(normalizePresetMaxConcurrency_ACU(0)).toBeUndefined();
    expect(normalizePresetMaxConcurrency_ACU(-2)).toBeUndefined();
    expect(normalizePresetMaxConcurrency_ACU(Number.NaN)).toBeUndefined();
    expect(normalizePresetMaxConcurrency_ACU(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(normalizePresetMaxConcurrency_ACU(true)).toBeUndefined();
    expect(normalizePresetMaxConcurrency_ACU(false)).toBeUndefined();
    expect(normalizePresetMaxConcurrency_ACU('abc')).toBeUndefined();
  });

  it('未设置并发限制时不限制并发', async () => {
    const gate = createDeferred<void>();
    let active = 0;
    let peak = 0;

    const tasks = Array.from({ length: 5 }, (_, i) =>
      withPresetConcurrencyLimit_ACU('preset-a', undefined, null, async () => {
        active += 1;
        peak = Math.max(peak, active);
        await gate.promise;
        active -= 1;
        return i;
      }),
    );

    await Promise.resolve();
    expect(peak).toBe(5);
    gate.resolve();
    expect(await Promise.all(tasks)).toEqual([0, 1, 2, 3, 4]);
  });

  it('配置并发上限后限制在途数量并按 FIFO 顺序放行', async () => {
    const d1 = createDeferred<void>();
    const d2 = createDeferred<void>();
    const d3 = createDeferred<void>();
    const d4 = createDeferred<void>();
    const deferreds = [d1, d2, d3, d4];

    const started: number[] = [];
    let active = 0;
    let peak = 0;

    const tasks = deferreds.map((d, i) =>
      withPresetConcurrencyLimit_ACU('preset-a', 2, null, async () => {
        started.push(i + 1);
        active += 1;
        peak = Math.max(peak, active);
        await d.promise;
        active -= 1;
        return i + 1;
      }),
    );

    await Promise.resolve();
    expect(started).toEqual([1, 2]);
    expect(peak).toBe(2);

    d1.resolve();
    await vi.waitFor(() => expect(started).toEqual([1, 2, 3]));

    d2.resolve();
    await vi.waitFor(() => expect(started).toEqual([1, 2, 3, 4]));

    d3.resolve();
    d4.resolve();
    expect(await Promise.all(tasks)).toEqual([1, 2, 3, 4]);
    expect(peak).toBe(2);
  });

  it('不同预设互不干扰，各自独立计数', async () => {
    const gateA = createDeferred<void>();
    const gateB = createDeferred<void>();
    const started: string[] = [];

    const taskA1 = withPresetConcurrencyLimit_ACU('preset-a', 1, null, async () => {
      started.push('A1');
      await gateA.promise;
    });
    const taskA2 = withPresetConcurrencyLimit_ACU('preset-a', 1, null, async () => {
      started.push('A2');
    });
    const taskB1 = withPresetConcurrencyLimit_ACU('preset-b', 1, null, async () => {
      started.push('B1');
      await gateB.promise;
    });

    await Promise.resolve();
    expect(started).toEqual(['A1', 'B1']);

    gateA.resolve();
    gateB.resolve();
    await Promise.all([taskA1, taskA2, taskB1]);
    expect(started).toEqual(['A1', 'B1', 'A2']);
  });

  it('在途任务抛错时也会释放槽位，后续排队任务可继续执行', async () => {
    const firstGate = createDeferred<void>();
    const p1 = withPresetConcurrencyLimit_ACU('preset-a', 1, null, async () => {
      await firstGate.promise;
      throw new Error('boom');
    });
    const p2 = withPresetConcurrencyLimit_ACU('preset-a', 1, null, async () => 'ok');

    firstGate.reject(new Error('boom'));
    await expect(p1).rejects.toThrow('boom');
    expect(await p2).toBe('ok');
  });

  it('排队期间触发 abort 会立即以 AbortError 拒绝，不泄露槽位也不阻塞后续排队者', async () => {
    const gate1 = createDeferred<void>();
    const ac2 = new AbortController();
    const order: string[] = [];

    const p1 = withPresetConcurrencyLimit_ACU('preset-a', 1, null, async () => {
      order.push('1');
      await gate1.promise;
    });
    const p2 = withPresetConcurrencyLimit_ACU('preset-a', 1, ac2.signal, async () => {
      order.push('2');
    });
    const p3 = withPresetConcurrencyLimit_ACU('preset-a', 1, null, async () => {
      order.push('3');
      return 'done-3';
    });

    await Promise.resolve();
    expect(order).toEqual(['1']);

    ac2.abort();
    const err2 = await p2.catch((e: Error) => e);
    expect((err2 as Error).name).toBe('AbortError');

    gate1.resolve();
    await p1;
    expect(await p3).toBe('done-3');
    expect(order).toEqual(['1', '3']);
  });

  it('已中止的 signal 直接抛出 AbortError 且不执行任务', async () => {
    const ac = new AbortController();
    ac.abort();
    let executed = false;

    const err = await withPresetConcurrencyLimit_ACU('preset-a', 2, ac.signal, async () => {
      executed = true;
      return 'should-not-run';
    }).catch((e: Error) => e);

    expect((err as Error).name).toBe('AbortError');
    expect(executed).toBe(false);
  });

  it('调高并发上限时立即唤醒队列中等待的任务', async () => {
    const gate1 = createDeferred<void>();
    const gate2 = createDeferred<void>();
    const started: string[] = [];

    const release1 = await acquirePresetConcurrencySlot_ACU('preset-a', 1);
    started.push('1');

    const p2 = withPresetConcurrencyLimit_ACU('preset-a', 1, null, async () => {
      started.push('2');
      await gate2.promise;
    });

    await Promise.resolve();
    expect(started).toEqual(['1']);

    // 同一预设后续以更高上限请求，立即唤醒排队中的任务 2，并允许任务 3 并发进入
    const p3 = withPresetConcurrencyLimit_ACU('preset-a', 3, null, async () => {
      started.push('3');
      await gate1.promise;
    });

    await vi.waitFor(() => expect(started).toEqual(['1', '2', '3']));

    release1();
    gate1.resolve();
    gate2.resolve();
    await Promise.all([p2, p3]);
  });
});
