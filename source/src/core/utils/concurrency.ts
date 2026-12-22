import { getAbortReason } from './abort';

/**
 * 有界并发映射：结果按输入顺序返回，最多同时运行 limit 个任务。
 * 任一任务失败或 signal 中止时整体 reject，并停止调度新任务（已在途任务自然收尾，结果被忽略）。
 */
export function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (signal?.aborted) return Promise.reject(getAbortReason(signal));
  if (items.length === 0) return Promise.resolve([]);

  const results = new Array<R>(items.length);
  const workerCount = Math.max(1, Math.min(items.length, Math.floor(Number(limit) || 1)));
  let cursor = 0;
  let active = 0;
  let stopped = false;
  let settled = false;

  return new Promise<R[]>((resolve, reject) => {
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', handleAbort);
      action();
    };
    function handleAbort(): void {
      if (!signal) return;
      stopped = true;
      finish(() => reject(getAbortReason(signal)));
    }
    signal?.addEventListener('abort', handleAbort, { once: true });

    const launch = (): void => {
      if (stopped) return;
      if (cursor >= items.length) {
        if (active === 0) finish(() => resolve(results));
        return;
      }
      const index = cursor;
      cursor += 1;
      active += 1;
      const onFulfilled = (value: R): void => {
        active -= 1;
        if (stopped) return;
        results[index] = value;
        launch();
      };
      const onRejected = (error: unknown): void => {
        active -= 1;
        if (stopped) return;
        stopped = true;
        finish(() => reject(error));
      };
      try {
        void Promise.resolve(worker(items[index], index)).then(onFulfilled, onRejected);
      } catch (error) {
        onRejected(error);
      }
    };

    for (let workerIndex = 0; workerIndex < workerCount; workerIndex += 1) launch();
  });
}

export interface SerialQueue {
  /** 任务按入队顺序串行执行；前一个任务失败不会阻断后续任务。 */
  run<T>(task: () => T | Promise<T>): Promise<T>;
  readonly pending: number;
  /** 等待当前已入队任务全部结束（成功或失败）。 */
  whenIdle(): Promise<void>;
}

export function createSerialQueue(): SerialQueue {
  let tail: Promise<void> = Promise.resolve();
  let pending = 0;
  return {
    run<T>(task: () => T | Promise<T>): Promise<T> {
      pending += 1;
      const result = tail.then(() => task());
      tail = result.then(
        () => { pending -= 1; },
        () => { pending -= 1; },
      );
      return result;
    },
    get pending(): number {
      return pending;
    },
    whenIdle(): Promise<void> {
      return tail;
    },
  };
}

export interface DebouncedFunction<Args extends unknown[]> {
  (...args: Args): void;
  cancel(): void;
  flush(): void;
  readonly pending: boolean;
}

export function debounce<Args extends unknown[]>(
  fn: (...args: Args) => void,
  waitMs: number,
): DebouncedFunction<Args> {
  const delay = Math.max(0, Number(waitMs) || 0);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastArgs: Args | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const invoke = (): void => {
    const args = lastArgs;
    clearTimer();
    lastArgs = null;
    if (args !== null) fn(...args);
  };
  const debounced = ((...args: Args): void => {
    lastArgs = args;
    clearTimer();
    timer = setTimeout(invoke, delay);
  }) as DebouncedFunction<Args>;
  debounced.cancel = (): void => {
    clearTimer();
    lastArgs = null;
  };
  debounced.flush = (): void => {
    if (lastArgs !== null) invoke();
  };
  Object.defineProperty(debounced, 'pending', {
    get: () => timer !== null,
  });
  return debounced;
}

export interface ThrottledFunction<Args extends unknown[]> {
  (...args: Args): void;
  cancel(): void;
  /** 立即执行等待中的尾随调用并结束当前冷却窗口。 */
  flush(): void;
  readonly pending: boolean;
}

export function throttle<Args extends unknown[]>(
  fn: (...args: Args) => void,
  waitMs: number,
): ThrottledFunction<Args> {
  const windowMs = Math.max(0, Number(waitMs) || 0);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let trailingArgs: Args | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const startWindow = (): void => {
    timer = setTimeout(() => {
      timer = null;
      const args = trailingArgs;
      trailingArgs = null;
      if (args !== null) {
        fn(...args);
        startWindow();
      }
    }, windowMs);
  };
  const throttled = ((...args: Args): void => {
    if (timer === null) {
      fn(...args);
      startWindow();
    } else {
      trailingArgs = args;
    }
  }) as ThrottledFunction<Args>;
  throttled.cancel = (): void => {
    clearTimer();
    trailingArgs = null;
  };
  throttled.flush = (): void => {
    if (trailingArgs === null) return;
    const args = trailingArgs;
    trailingArgs = null;
    clearTimer();
    fn(...args);
  };
  Object.defineProperty(throttled, 'pending', {
    get: () => trailingArgs !== null,
  });
  return throttled;
}
