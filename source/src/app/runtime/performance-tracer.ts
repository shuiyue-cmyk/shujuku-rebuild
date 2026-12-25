/**
 * app/runtime/performance-tracer.ts — Bounded ring-buffer performance span tracer.
 *
 * Implements `IPerformanceTracer` with explicit clock injection, monotonic run/span
 * correlation IDs, and idempotent `end()` handles. Zero global mutable state.
 */

import { SYSTEM_CLOCK, type Clock } from '../../core/contracts';
import type { IPerformanceTracer, PerformanceSpanRecord } from '../contracts';

export const DEFAULT_MAX_PERFORMANCE_SPANS = 500;

export interface PerformanceTracerOptions {
  readonly clock?: Clock;
  readonly maxSpans?: number;
}

export interface PerformanceSpanHandle {
  readonly id: string;
  readonly runId: string;
  end(extraMeta?: Readonly<Record<string, unknown>>): PerformanceSpanRecord;
}

function cloneMeta(
  meta?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
  if (!meta) return undefined;
  return { ...meta };
}

function mergeMeta(
  base?: Readonly<Record<string, unknown>>,
  extra?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
  if (!base && !extra) return undefined;
  if (!base) return { ...extra };
  if (!extra) return { ...base };
  return { ...base, ...extra };
}

function cloneSpanRecord(record: PerformanceSpanRecord): PerformanceSpanRecord {
  const copy: {
    id: string;
    runId: string;
    name: string;
    startedAt: number;
    endedAt?: number;
    durationMs?: number;
    meta?: Readonly<Record<string, unknown>>;
  } = {
    id: record.id,
    runId: record.runId,
    name: record.name,
    startedAt: record.startedAt,
  };
  if (record.endedAt !== undefined) copy.endedAt = record.endedAt;
  if (record.durationMs !== undefined) copy.durationMs = record.durationMs;
  if (record.meta !== undefined) copy.meta = cloneMeta(record.meta);
  return copy;
}

/**
 * Instance-scoped ring buffer recording performance spans for runtime diagnostics.
 */
export class PerformanceTracer implements IPerformanceTracer {
  private readonly clock: Clock;
  private readonly maxSpans: number;
  private readonly buffer: Array<PerformanceSpanRecord | undefined>;
  private head = 0;
  private count = 0;
  private nextSpanSeq = 1;
  private nextRunSeq = 1;
  private readonly indexById = new Map<string, number>();

  constructor(options: PerformanceTracerOptions = {}) {
    this.clock = options.clock ?? SYSTEM_CLOCK;
    const rawMax = options.maxSpans ?? DEFAULT_MAX_PERFORMANCE_SPANS;
    this.maxSpans = Number.isFinite(rawMax) && rawMax >= 1 ? Math.floor(rawMax) : DEFAULT_MAX_PERFORMANCE_SPANS;
    this.buffer = new Array<PerformanceSpanRecord | undefined>(this.maxSpans);
  }

  startSpan(
    name: string,
    meta?: Readonly<Record<string, unknown>>,
    runId?: string,
  ): PerformanceSpanHandle {
    const id = `span_${this.nextSpanSeq++}`;
    const trimmedRunId = typeof runId === 'string' ? runId.trim() : '';
    const resolvedRunId = trimmedRunId.length > 0 ? trimmedRunId : `run_${this.nextRunSeq++}`;
    const startedAt = this.clock.now();
    const initialMeta = cloneMeta(meta);

    const openRecord: PerformanceSpanRecord =
      initialMeta !== undefined
        ? { id, runId: resolvedRunId, name, startedAt, meta: initialMeta }
        : { id, runId: resolvedRunId, name, startedAt };

    this.pushRecord(openRecord);

    let finalized: PerformanceSpanRecord | null = null;

    return {
      id,
      runId: resolvedRunId,
      end: (extraMeta?: Readonly<Record<string, unknown>>): PerformanceSpanRecord => {
        if (finalized !== null) {
          return cloneSpanRecord(finalized);
        }

        const endedAt = this.clock.now();
        const durationMs = Math.max(0, endedAt - startedAt);
        const mergedMeta = mergeMeta(initialMeta, extraMeta);

        const completed: PerformanceSpanRecord =
          mergedMeta !== undefined
            ? { id, runId: resolvedRunId, name, startedAt, endedAt, durationMs, meta: mergedMeta }
            : { id, runId: resolvedRunId, name, startedAt, endedAt, durationMs };

        finalized = completed;
        this.updateRecordIfPresent(id, completed);
        return cloneSpanRecord(completed);
      },
    };
  }

  getRecentSpans(limit?: number): readonly PerformanceSpanRecord[] {
    if (this.count === 0) return [];
    const ordered = this.readOrderedSpans();
    if (limit === undefined || !Number.isFinite(limit) || limit <= 0 || limit >= ordered.length) {
      return ordered;
    }
    const take = Math.max(1, Math.floor(limit));
    return ordered.slice(ordered.length - take);
  }

  getRun(runId: string): readonly PerformanceSpanRecord[] {
    if (this.count === 0 || !runId) return [];
    const out: PerformanceSpanRecord[] = [];
    const ordered = this.readOrderedSpans();
    for (const span of ordered) {
      if (span.runId === runId) {
        out.push(span);
      }
    }
    return out;
  }

  clearSpans(): void {
    this.buffer.fill(undefined);
    this.head = 0;
    this.count = 0;
    this.indexById.clear();
  }

  private pushRecord(record: PerformanceSpanRecord): void {
    const slot = (this.head + this.count) % this.maxSpans;
    if (this.count === this.maxSpans) {
      const evicted = this.buffer[slot];
      if (evicted) {
        this.indexById.delete(evicted.id);
      }
      this.head = (this.head + 1) % this.maxSpans;
    } else {
      this.count += 1;
    }
    this.buffer[slot] = record;
    this.indexById.set(record.id, slot);
  }

  private updateRecordIfPresent(id: string, record: PerformanceSpanRecord): void {
    const slot = this.indexById.get(id);
    if (slot === undefined) return;
    const existing = this.buffer[slot];
    if (!existing || existing.id !== id) return;
    this.buffer[slot] = record;
  }

  private readOrderedSpans(): PerformanceSpanRecord[] {
    const result: PerformanceSpanRecord[] = [];
    for (let i = 0; i < this.count; i += 1) {
      const slot = (this.head + i) % this.maxSpans;
      const item = this.buffer[slot];
      if (item) {
        result.push(cloneSpanRecord(item));
      }
    }
    return result;
  }
}
