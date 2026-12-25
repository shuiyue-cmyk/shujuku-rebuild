/**
 * core/concurrency.ts — Deterministic concurrency & scheduling primitives.
 *
 * Zero global mutable state, zero external dependencies outside core.
 */

import { SYSTEM_CLOCK, type Clock, type EpochToken } from './contracts';

// ─── Epoch Guard ────────────────────────────────────────────────────────────

export class StaleEpochError extends Error {
  readonly expected: EpochToken;
  readonly actual: EpochToken;

  constructor(expected: EpochToken, actual: EpochToken, message?: string) {
    super(message ?? `Stale epoch: expected ${expected}, current is ${actual}`);
    this.name = 'StaleEpochError';
    this.expected = expected;
    this.actual = actual;
  }
}

/**
 * Monotonic epoch counter used to invalidate in-flight async work across
 * chat switches, reloads, or workspace resets.
 */
export class EpochGuard {
  private epoch: EpochToken;

  constructor(initialEpoch: EpochToken = 0) {
    this.epoch = initialEpoch;
  }

  current(): EpochToken {
    return this.epoch;
  }

  advance(): EpochToken {
    this.epoch += 1;
    return this.epoch;
  }

  isCurrent(token: EpochToken): boolean {
    return token === this.epoch;
  }

  assertCurrent(token: EpochToken, message?: string): void {
    if (token !== this.epoch) {
      throw new StaleEpochError(token, this.epoch, message);
    }
  }
}

// ─── Abort Helpers ──────────────────────────────────────────────────────────

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error(
    typeof signal.reason === 'string' && signal.reason
      ? signal.reason
      : 'Operation aborted',
  );
  error.name = 'AbortError';
  return error;
}

// ─── Keyed Async Queue ──────────────────────────────────────────────────────

interface QueueEntry {
  readonly run: () => Promise<void>;
  readonly cancelled: () => boolean;
}

/**
 * Serializes async tasks in strict FIFO order per string key while allowing
 * tasks on distinct keys to execute concurrently.
 *
 * Cancellation via `AbortSignal` skips tasks that have not yet started executing.
 */
export class KeyedAsyncQueue {
  private readonly queues = new Map<string, QueueEntry[]>();
  private readonly activeKeys = new Set<string>();

  enqueue<T>(
    key: string,
    fn: () => Promise<T> | T,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let started = false;

      const onAbort = (): void => {
        if (started || settled) return;
        settled = true;
        cleanupAbort();
        this.removePendingEntry(key, entry);
        reject(createAbortError(signal!));
      };

      const cleanupAbort = (): void => {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const entry: QueueEntry = {
        cancelled: () => settled,
        run: async () => {
          if (settled) return;
          if (signal?.aborted) {
            settled = true;
            cleanupAbort();
            reject(createAbortError(signal));
            return;
          }
          started = true;
          cleanupAbort();
          try {
            const value = await fn();
            settled = true;
            resolve(value);
          } catch (error) {
            settled = true;
            reject(error);
          }
        },
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      let list = this.queues.get(key);
      if (!list) {
        list = [];
        this.queues.set(key, list);
      }
      list.push(entry);

      if (!this.activeKeys.has(key)) {
        void this.pump(key);
      }
    });
  }

  pendingCount(key: string): number {
    const list = this.queues.get(key);
    if (!list) return 0;
    let count = 0;
    for (const entry of list) {
      if (!entry.cancelled()) count += 1;
    }
    return count;
  }

  async drainAll(): Promise<void> {
    while (this.activeKeys.size > 0 || this.hasPending()) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  }

  private hasPending(): boolean {
    for (const list of this.queues.values()) {
      if (list.length > 0) return true;
    }
    return false;
  }

  private removePendingEntry(key: string, target: QueueEntry): void {
    const list = this.queues.get(key);
    if (!list) return;
    const idx = list.indexOf(target);
    if (idx !== -1) {
      list.splice(idx, 1);
    }
    if (list.length === 0 && !this.activeKeys.has(key)) {
      this.queues.delete(key);
    }
  }

  private async pump(key: string): Promise<void> {
    this.activeKeys.add(key);
    try {
      while (true) {
        const list = this.queues.get(key);
        if (!list || list.length === 0) {
          this.queues.delete(key);
          break;
        }
        const entry = list.shift()!;
        if (entry.cancelled()) continue;
        await entry.run();
      }
    } finally {
      this.activeKeys.delete(key);
      const remaining = this.queues.get(key);
      if (remaining && remaining.length > 0) {
        void this.pump(key);
      } else {
        this.queues.delete(key);
      }
    }
  }
}

// ─── Coalesced Scheduler ────────────────────────────────────────────────────

export interface TimerAdapter {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const DEFAULT_TIMER: TimerAdapter = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface CoalescedSchedulerOptions {
  readonly delayMs: number;
  readonly maxWaitMs?: number;
  readonly timer?: TimerAdapter;
  readonly clock?: Clock;
  /**
   * Receives task failures from the timer-driven path, where no caller awaits
   * the execution promise. Without it, timer-path failures are swallowed
   * instead of surfacing as unhandled rejections.
   */
  readonly onError?: (error: unknown) => void;
}

/**
 * Coalesces rapid `schedule()` requests so `task` runs after `delayMs` of quiet,
 * bounded by an optional `maxWaitMs` ceiling from the first pending request.
 * Supports injectable timer and clock for deterministic unit tests.
 */
export class CoalescedScheduler {
  private readonly delayMs: number;
  private readonly maxWaitMs: number | undefined;
  private readonly timer: TimerAdapter;
  private readonly clock: Clock;
  private readonly onError: ((error: unknown) => void) | undefined;
  private readonly task: () => void | Promise<void>;

  private timerHandle: unknown = null;
  private hasTimer = false;
  private pending = false;
  private firstScheduledAt = 0;
  private inFlight: Promise<void> | null = null;

  constructor(task: () => void | Promise<void>, options: CoalescedSchedulerOptions) {
    this.task = task;
    this.delayMs = Math.max(0, options.delayMs);
    this.maxWaitMs = options.maxWaitMs !== undefined ? Math.max(0, options.maxWaitMs) : undefined;
    this.timer = options.timer ?? DEFAULT_TIMER;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.onError = options.onError;
  }

  get isPending(): boolean {
    return this.pending;
  }

  schedule(): void {
    const now = this.clock.now();
    if (!this.pending) {
      this.pending = true;
      this.firstScheduledAt = now;
    }

    this.clearTimer();

    let waitMs = this.delayMs;
    if (this.maxWaitMs !== undefined) {
      const elapsed = Math.max(0, now - this.firstScheduledAt);
      const remaining = Math.max(0, this.maxWaitMs - elapsed);
      waitMs = Math.min(waitMs, remaining);
    }

    this.hasTimer = true;
    this.timerHandle = this.timer.setTimeout(() => {
      this.hasTimer = false;
      this.timerHandle = null;
      this.executePending().catch((error: unknown) => {
        this.onError?.(error);
      });
    }, waitMs);
  }

  flush(): Promise<void> {
    this.clearTimer();
    if (this.pending) {
      return this.executePending();
    }
    return this.inFlight ?? Promise.resolve();
  }

  cancel(): void {
    this.clearTimer();
    this.pending = false;
    this.firstScheduledAt = 0;
  }

  private clearTimer(): void {
    if (this.hasTimer) {
      this.timer.clearTimeout(this.timerHandle);
      this.hasTimer = false;
      this.timerHandle = null;
    }
  }

  private executePending(): Promise<void> {
    if (!this.pending) {
      return this.inFlight ?? Promise.resolve();
    }
    this.pending = false;
    this.firstScheduledAt = 0;

    const run = async (): Promise<void> => {
      try {
        await this.task();
      } finally {
        if (this.inFlight === currentPromise) {
          this.inFlight = null;
        }
      }
    };

    const previous = this.inFlight;
    const currentPromise: Promise<void> = previous ? previous.then(run, run) : run();
    this.inFlight = currentPromise;
    return currentPromise;
  }
}

// ─── Bounded Concurrency Map ────────────────────────────────────────────────

/**
 * Maps `items` with at most `concurrency` concurrent executions of `mapper`,
 * preserving input order in the returned array. Rejects immediately on abort
 * or on the first mapper rejection.
 */
export async function mapWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number, signal?: AbortSignal) => Promise<R> | R,
  signal?: AbortSignal,
): Promise<R[]> {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
  if (items.length === 0) {
    return [];
  }

  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(items.length, Math.floor(Number(concurrency) || 1)));
  let nextIndex = 0;
  let failed = false;

  let abortReject: ((err: Error) => void) | null = null;
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        abortReject = reject;
      })
    : null;

  const onAbort = (): void => {
    failed = true;
    abortReject?.(createAbortError(signal!));
  };

  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const worker = async (): Promise<void> => {
    while (!failed && nextIndex < items.length) {
      if (signal?.aborted) {
        failed = true;
        throw createAbortError(signal);
      }
      const index = nextIndex;
      nextIndex += 1;
      const item = items[index]!;
      try {
        results[index] = await mapper(item, index, signal);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };

  const workPromise = Promise.all(
    Array.from({ length: limit }, () => worker()),
  ).then(() => results);

  try {
    if (abortPromise) {
      return await Promise.race([workPromise, abortPromise]);
    }
    return await workPromise;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}
