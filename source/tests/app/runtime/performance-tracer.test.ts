import { describe, expect, it } from 'vitest';
import { PerformanceTracer } from '@app/runtime/performance-tracer';

function createStepClock(start = 1000, step = 10): {
  now: () => number;
  advance: (ms: number) => void;
  set: (ms: number) => void;
} {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    set: (ms: number) => {
      current = ms;
    },
  };
}

describe('PerformanceTracer', () => {
  it('records spans with duration, metadata merge, and idempotent end()', () => {
    const clock = createStepClock(500);
    const tracer = new PerformanceTracer({ clock });

    const initialMeta: Record<string, unknown> = { phase: 'boot', step: 1 };
    const handle = tracer.startSpan('app.bootstrap', initialMeta);

    // Mutating caller metadata after startSpan must not affect recorded span.
    initialMeta['phase'] = 'corrupted';

    clock.advance(42);
    const firstEnd = handle.end({ step: 2, ok: true });

    clock.advance(999);
    const secondEnd = handle.end({ step: 99, ok: false });

    expect(firstEnd).toEqual({
      id: handle.id,
      runId: handle.runId,
      name: 'app.bootstrap',
      startedAt: 500,
      endedAt: 542,
      durationMs: 42,
      meta: { phase: 'boot', step: 2, ok: true },
    });
    expect(secondEnd).toEqual(firstEnd);

    const recent = tracer.getRecentSpans();
    expect(recent).toHaveLength(1);
    expect(recent[0]).toEqual(firstEnd);
  });

  it('enforces bounded ring buffer cap by evicting oldest spans first', () => {
    const clock = createStepClock(0);
    const tracer = new PerformanceTracer({ clock, maxSpans: 3 });

    for (let i = 1; i <= 5; i += 1) {
      const span = tracer.startSpan(`op.${i}`);
      clock.advance(5);
      span.end({ seq: i });
    }

    const all = tracer.getRecentSpans();
    expect(all.map(s => s.name)).toEqual(['op.3', 'op.4', 'op.5']);

    const limited = tracer.getRecentSpans(2);
    expect(limited.map(s => s.name)).toEqual(['op.4', 'op.5']);
  });

  it('groups spans by runId and filters cleanly', () => {
    const clock = createStepClock(100);
    const tracer = new PerformanceTracer({ clock });

    const rootA = tracer.startSpan('chat_changed', undefined, 'run_A');
    const childA = tracer.startSpan('table.load', { chatId: 'c1' }, rootA.runId);
    const other = tracer.startSpan('vector.sync', undefined, 'run_B');

    clock.advance(15);
    childA.end({ ok: true });
    clock.advance(5);
    rootA.end({ ok: true });
    clock.advance(2);
    other.end({ ok: true });

    const runASpans = tracer.getRun('run_A');
    expect(runASpans.map(s => s.name)).toEqual(['chat_changed', 'table.load']);
    expect(tracer.getRun('run_B').map(s => s.name)).toEqual(['vector.sync']);
    expect(tracer.getRun('nonexistent')).toEqual([]);
  });

  it('handles clearSpans() and end() on evicted or cleared spans safely', () => {
    const clock = createStepClock(200);
    const tracer = new PerformanceTracer({ clock, maxSpans: 2 });

    const s1 = tracer.startSpan('s1');
    const s2 = tracer.startSpan('s2');
    const s3 = tracer.startSpan('s3'); // evicts s1

    clock.advance(10);
    const s1Ended = s1.end({ late: true });
    expect(s1Ended.durationMs).toBe(10);
    expect(tracer.getRecentSpans().map(s => s.name)).toEqual(['s2', 's3']);

    tracer.clearSpans();
    expect(tracer.getRecentSpans()).toEqual([]);

    clock.advance(20);
    const s2Ended = s2.end();
    expect(s2Ended.durationMs).toBe(30);
    // Cleared buffer stays empty — late end() must not resurrect cleared spans.
    expect(tracer.getRecentSpans()).toEqual([]);

    s3.end();
    expect(tracer.getRecentSpans()).toEqual([]);
  });

  it('isolates state across separate PerformanceTracer instances', () => {
    const t1 = new PerformanceTracer();
    const t2 = new PerformanceTracer();

    t1.startSpan('only_in_t1').end();
    expect(t1.getRecentSpans()).toHaveLength(1);
    expect(t2.getRecentSpans()).toHaveLength(0);
  });
});
