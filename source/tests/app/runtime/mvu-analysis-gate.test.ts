import { describe, expect, it, vi } from 'vitest';
import type { HostEventListener, IHostGateway } from '@core/contracts';
import {
  MVU_ANALYSIS_ENDED_EVENT,
  MVU_ANALYSIS_STARTED_EVENT,
  MvuAnalysisGate,
} from '@app/runtime/mvu-analysis-gate';

function createEventHost(chatId = 'chat_1') {
  const map = new Map<string, Set<HostEventListener>>();
  const host = {
    getChatId: () => chatId,
    onHostEvent: (name: string, fn: HostEventListener) => {
      const set = map.get(name) ?? new Set<HostEventListener>();
      set.add(fn);
      map.set(name, set);
      return () => {
        set.delete(fn);
      };
    },
  } as unknown as IHostGateway;
  return {
    host,
    emit(name: string) {
      for (const fn of map.get(name) ?? []) {
        void fn();
      }
    },
  };
}

describe('MvuAnalysisGate', () => {
  it('passes through synchronously with zero overhead when MVU is absent', async () => {
    const { host } = createEventHost();
    const gate = new MvuAnalysisGate({
      host,
      getWindow: () => ({}),
    });
    const res = await gate.waitForSettle();
    expect(res).toEqual({
      reason: 'mvu_absent',
      delayed: false,
      suspended: false,
      elapsedMs: 0,
      depth: 0,
      mergedIntoExisting: false,
    });
    gate.dispose();
  });

  it('suspends while extra analysis is running, merges concurrent waits, and releases on ended', async () => {
    let active = true;
    const { host, emit } = createEventHost();
    const gate = new MvuAnalysisGate({
      host,
      getWindow: () => ({ Mvu: { isDuringExtraAnalysis: () => active } }),
      observeWindowMs: 500,
      pollIntervalMs: 5000,
      endedSettleMs: 20,
    });
    gate.attach();

    const first = gate.waitForSettle();
    const second = gate.waitForSettle();
    expect(gate.getState().phase).toBe('suspend');

    active = false;
    emit(MVU_ANALYSIS_ENDED_EVENT);

    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.reason).toBe('analysis_ended');
    expect(r1.suspended).toBe(true);
    expect(r1.mergedIntoExisting).toBe(false);
    expect(r2.mergedIntoExisting).toBe(true);
    gate.dispose();
  });

  it('bypasses observe window after consecutive misses and resets on started or chat change', async () => {
    const { host, emit } = createEventHost();
    const gate = new MvuAnalysisGate({
      host,
      getWindow: () => ({ Mvu: { isDuringExtraAnalysis: () => false } }),
      observeWindowMs: 10,
      pollIntervalMs: 5000,
      observeMissLimit: 2,
    });
    gate.attach();

    const r1 = await gate.waitForSettle();
    expect(r1.reason).toBe('observation_window_elapsed');
    const r2 = await gate.waitForSettle();
    expect(r2.reason).toBe('observation_window_elapsed');
    expect(gate.getState().observeBypassed).toBe(true);

    const r3 = await gate.waitForSettle();
    expect(r3.reason).toBe('observation_bypassed');
    expect(r3.delayed).toBe(false);

    emit(MVU_ANALYSIS_STARTED_EVENT);
    expect(gate.getState().observeBypassed).toBe(false);
    emit(MVU_ANALYSIS_ENDED_EVENT);

    gate.resetChat('chat_2');
    expect(gate.getState().observeMissCount).toBe(0);
    gate.dispose();
  });

  it('releases via poll fallback when ended event is lost', async () => {
    let active = true;
    const { host } = createEventHost();
    const gate = new MvuAnalysisGate({
      host,
      getWindow: () => ({ Mvu: { isDuringExtraAnalysis: () => active } }),
      observeWindowMs: 500,
      pollIntervalMs: 15,
    });

    const wait = gate.waitForSettle();
    setTimeout(() => {
      active = false;
    }, 10);

    const res = await wait;
    expect(res.reason).toBe('poll_fallback');
    expect(gate.getState().depth).toBe(0);
    gate.dispose();
  });

  it('schedules debounced rerun when latest floor was already processed and respects ignoreMvuUpdate', async () => {
    vi.useFakeTimers();
    try {
      const { host, emit } = createEventHost();
      const onRerun = vi.fn();
      const hasProcessedFloor = vi.fn(() => true);
      const clearProcessedFloor = vi.fn();
      let ignoreMvu = true;

      const gate = new MvuAnalysisGate({
        host,
        getWindow: () => ({ Mvu: { isDuringExtraAnalysis: () => false } }),
        getIgnoreMvuUpdate: () => ignoreMvu,
        getLatestFloorKey: () => 'floor_5',
        hasProcessedFloor,
        clearProcessedFloor,
        onRerun,
        rerunDebounceMs: 100,
      });
      gate.attach();

      emit(MVU_ANALYSIS_ENDED_EVENT);
      vi.advanceTimersByTime(120);

      expect(hasProcessedFloor).toHaveBeenCalledWith('floor_5', false);
      expect(clearProcessedFloor).toHaveBeenCalledWith('floor_5', false);
      expect(onRerun).toHaveBeenCalledTimes(1);

      ignoreMvu = false;
      emit(MVU_ANALYSIS_ENDED_EVENT);
      vi.advanceTimersByTime(120);
      expect(clearProcessedFloor).toHaveBeenLastCalledWith('floor_5', true);
      expect(onRerun).toHaveBeenCalledTimes(2);
      gate.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('resetChat invalidates an in-flight settle wait immediately', async () => {
    const { host } = createEventHost('chat_1');
    const gate = new MvuAnalysisGate({
      host,
      getWindow: () => ({ Mvu: { isDuringExtraAnalysis: () => true } }),
      observeWindowMs: 500,
      pollIntervalMs: 5000,
    });
    gate.attach();

    const wait = gate.waitForSettle();
    expect(gate.getState().waiting).toBe(true);

    gate.resetChat('chat_2');
    const res = await wait;
    expect(res.reason).toBe('invalidated');
    expect(gate.getState().waiting).toBe(false);

    gate.dispose();
  });

  it('dispose settles pending waits and attach revives the gate for a restart cycle', async () => {
    const { host } = createEventHost('chat_1');
    const gate = new MvuAnalysisGate({
      host,
      getWindow: () => ({ Mvu: { isDuringExtraAnalysis: () => true } }),
      observeWindowMs: 500,
      pollIntervalMs: 5000,
    });
    gate.attach();
    const wait = gate.waitForSettle();
    gate.dispose();
    const res = await wait;
    expect(res.reason).toBe('gate_error');

    const afterDispose = await gate.waitForSettle();
    expect(afterDispose.reason).toBe('mvu_absent');

    gate.attach();
    const revived = gate.waitForSettle();
    expect(gate.getState().waiting).toBe(true);
    gate.dispose();
    await revived;
  });
});
