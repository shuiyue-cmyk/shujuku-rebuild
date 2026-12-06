// service/ai/preset-concurrency-limiter.ts — 预设级并发限制
// 每个配置了并发限制的 API 预设独立计数：同时最多 maxConcurrency 个请求在途，
// 超出时按 FIFO 排队等待前面请求结束（完成或失败均释放槽位），期间响应 abort 信号。

export function normalizePresetMaxConcurrency_ACU(value: unknown): number | undefined {
  if (typeof value === 'boolean') return undefined;
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw < 1) return undefined;
  return Math.floor(raw);
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

interface ConcurrencyBucket {
  active: number;
  limit: number;
  waiters: Waiter[];
}

const bucketsByPreset = new Map<string, ConcurrencyBucket>();

function createAbortError_ACU(): Error {
  const err = new Error('请求已取消');
  err.name = 'AbortError';
  return err;
}

function drainBucket_ACU(key: string, bucket: ConcurrencyBucket): void {
  while (bucket.waiters.length > 0 && bucket.active < bucket.limit) {
    const waiter = bucket.waiters.shift()!;
    waiter.cleanup();
    bucket.active += 1;
    waiter.resolve();
  }
  if (bucket.active <= 0 && bucket.waiters.length === 0) {
    bucketsByPreset.delete(key);
  }
}

export async function acquirePresetConcurrencySlot_ACU(
  key: string,
  maxConcurrency: unknown,
  options: { signal?: AbortSignal | null } = {},
): Promise<() => void> {
  const limit = normalizePresetMaxConcurrency_ACU(maxConcurrency);
  if (limit === undefined) {
    return () => {};
  }
  const signal = options.signal;
  if (signal?.aborted) {
    throw createAbortError_ACU();
  }

  const normalizedKey = String(key || '').trim() || '_current_config';
  let bucket = bucketsByPreset.get(normalizedKey);
  if (!bucket) {
    bucket = { active: 0, limit, waiters: [] };
    bucketsByPreset.set(normalizedKey, bucket);
  } else {
    bucket.limit = limit;
    bucketsByPreset.set(normalizedKey, bucket);
  }

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    bucket!.active = Math.max(0, bucket!.active - 1);
    drainBucket_ACU(normalizedKey, bucket!);
  };

  if (bucket.waiters.length === 0 && bucket.active < bucket.limit) {
    bucket.active += 1;
    return release;
  }

  await new Promise<void>((resolve, reject) => {
    const canListen = typeof (signal as any)?.addEventListener === 'function';
    const onAbort = (): void => {
      const idx = bucket!.waiters.indexOf(waiter);
      if (idx >= 0) {
        bucket!.waiters.splice(idx, 1);
      }
      waiter.cleanup();
      if (bucket!.active <= 0 && bucket!.waiters.length === 0) {
        bucketsByPreset.delete(normalizedKey);
      }
      reject(createAbortError_ACU());
    };
    const cleanup = (): void => {
      if (canListen) {
        try {
          (signal as any).removeEventListener?.('abort', onAbort);
        } catch {
          /* ignore */
        }
      }
    };
    const waiter: Waiter = { resolve, reject, cleanup };
    bucket!.waiters.push(waiter);
    if (canListen) {
      (signal as any).addEventListener('abort', onAbort, { once: true });
    }
    // 队列非空但本次传入了更高并发上限时，在此按 FIFO 顺序统一唤醒（保证先排队者先恢复）
    drainBucket_ACU(normalizedKey, bucket!);
  });

  return release;
}

export async function withPresetConcurrencyLimit_ACU<T>(
  key: string,
  maxConcurrency: unknown,
  signal: AbortSignal | null | undefined,
  task: () => Promise<T>,
): Promise<T> {
  const limit = normalizePresetMaxConcurrency_ACU(maxConcurrency);
  if (limit === undefined) {
    return await task();
  }
  const release = await acquirePresetConcurrencySlot_ACU(key, limit, { signal });
  try {
    return await task();
  } finally {
    release();
  }
}

/** 测试/调试用：清空全部并发计数与排队队列 */
export function resetPresetConcurrencyLimiter_ACU(): void {
  bucketsByPreset.clear();
}
