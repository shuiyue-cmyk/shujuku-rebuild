/**
 * domain/ai/limiters.ts — Instance-scoped per-preset rate & concurrency limiters.
 *
 * Zero global mutable state. Clock and sleep are injectable for deterministic testing.
 */

import { SYSTEM_CLOCK, type Clock } from '../../core/contracts';

export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const message =
    typeof signal?.reason === 'string' && signal.reason.length > 0
      ? signal.reason
      : 'Operation aborted';
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal));
      return;
    }
    const delay = Math.max(0, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeLimiterKey(key: string): string {
  const trimmed = key.trim();
  return trimmed.length > 0 ? trimmed : '_default';
}

// ─── Sliding-Window RPM Rate Limiter ────────────────────────────────────────

export interface PresetRateLimiterOptions {
  readonly clock?: Clock;
  readonly sleep?: SleepFn;
  readonly windowMs?: number;
}

const DEFAULT_WINDOW_MS = 60_000;

/**
 * Instance-scoped sliding-window requests-per-minute limiter keyed by preset.
 */
export class PresetRateLimiter {
  private readonly clock: Clock;
  private readonly sleep: SleepFn;
  private readonly windowMs: number;
  private readonly windows = new Map<string, number[]>();

  constructor(options: PresetRateLimiterOptions = {}) {
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.sleep = options.sleep ?? defaultSleep;
    this.windowMs =
      typeof options.windowMs === 'number' && Number.isFinite(options.windowMs) && options.windowMs > 0
        ? options.windowMs
        : DEFAULT_WINDOW_MS;
  }

  async acquire(key: string, rpm: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    if (!Number.isFinite(rpm) || rpm <= 0) {
      return;
    }

    const maxRequests = Math.max(1, Math.floor(rpm));
    const normalizedKey = normalizeLimiterKey(key);
    let timestamps = this.windows.get(normalizedKey);
    if (!timestamps) {
      timestamps = [];
      this.windows.set(normalizedKey, timestamps);
    }

    for (;;) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const now = this.clock.now();
      this.prune(timestamps, now);

      if (timestamps.length < maxRequests) {
        timestamps.push(now);
        return;
      }

      const oldest = timestamps[0];
      if (oldest === undefined) {
        timestamps.push(now);
        return;
      }

      const waitMs = Math.max(1, this.windowMs - (now - oldest));
      await this.sleep(waitMs, signal);
    }
  }

  clear(): void {
    this.windows.clear();
  }

  private prune(timestamps: number[], now: number): void {
    while (timestamps.length > 0) {
      const oldest = timestamps[0];
      if (oldest === undefined || now - oldest < this.windowMs) {
        break;
      }
      timestamps.shift();
    }
  }
}

// ─── FIFO Semaphore Concurrency Limiter ─────────────────────────────────────

interface Waiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

interface ConcurrencyBucket {
  active: number;
  limit: number;
  waiters: Waiter[];
}

function normalizeMaxConcurrency(value: number): number | undefined {
  if (!Number.isFinite(value) || value < 1) {
    return undefined;
  }
  return Math.floor(value);
}

/**
 * Instance-scoped per-preset semaphore with a strict FIFO waiter queue.
 */
export class PresetConcurrencyLimiter {
  private readonly buckets = new Map<string, ConcurrencyBucket>();

  async acquire(
    key: string,
    maxConcurrency: number,
    signal?: AbortSignal,
  ): Promise<() => void> {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const limit = normalizeMaxConcurrency(maxConcurrency);
    if (limit === undefined) {
      return () => {};
    }

    const normalizedKey = normalizeLimiterKey(key);
    let bucket = this.buckets.get(normalizedKey);
    if (!bucket) {
      bucket = { active: 0, limit, waiters: [] };
      this.buckets.set(normalizedKey, bucket);
    } else {
      bucket.limit = limit;
    }

    const targetBucket = bucket;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      targetBucket.active = Math.max(0, targetBucket.active - 1);
      this.drain(normalizedKey, targetBucket);
    };

    if (targetBucket.waiters.length === 0 && targetBucket.active < targetBucket.limit) {
      targetBucket.active += 1;
      return release;
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const idx = targetBucket.waiters.indexOf(waiter);
        if (idx >= 0) {
          targetBucket.waiters.splice(idx, 1);
        }
        waiter.cleanup();
        if (targetBucket.active <= 0 && targetBucket.waiters.length === 0) {
          this.buckets.delete(normalizedKey);
        }
        reject(createAbortError(signal));
      };

      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };

      const waiter: Waiter = { resolve, reject, cleanup };
      targetBucket.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });

      // If limit increased relative to active count, wake FIFO waiters immediately.
      this.drain(normalizedKey, targetBucket);
    });

    return release;
  }

  async run<T>(
    key: string,
    maxConcurrency: number,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    const limit = normalizeMaxConcurrency(maxConcurrency);
    if (limit === undefined) {
      return await fn();
    }
    const release = await this.acquire(key, limit, signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  getActiveCount(key: string): number {
    return this.buckets.get(normalizeLimiterKey(key))?.active ?? 0;
  }

  getQueueLength(key: string): number {
    return this.buckets.get(normalizeLimiterKey(key))?.waiters.length ?? 0;
  }

  clear(): void {
    for (const bucket of this.buckets.values()) {
      for (const waiter of bucket.waiters) {
        waiter.cleanup();
        waiter.reject(createAbortError());
      }
      bucket.waiters.length = 0;
      bucket.active = 0;
    }
    this.buckets.clear();
  }

  private drain(key: string, bucket: ConcurrencyBucket): void {
    while (bucket.waiters.length > 0 && bucket.active < bucket.limit) {
      const waiter = bucket.waiters.shift();
      if (!waiter) break;
      waiter.cleanup();
      bucket.active += 1;
      waiter.resolve();
    }
    if (bucket.active <= 0 && bucket.waiters.length === 0) {
      this.buckets.delete(key);
    }
  }
}
