/**
 * app/runtime/mvu-analysis-gate.ts — Lightweight instance-scoped MVU extra-analysis gate.
 *
 * When MVU (MagVarUpdate) is installed and runs extra-model variable parsing after
 * `GENERATION_ENDED`, auto-fill and content optimization wait for `mag_variable_update_ended`
 * (or `window.Mvu.isDuringExtraAnalysis()` clearing / timeout). When MVU is absent,
 * `waitForSettle()` resolves immediately with zero overhead and zero timers.
 *
 * Strict ES2020 TypeScript, zero `any`, zero global mutable state, zero legacy imports.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK, type Clock, type Disposable, type IHostGateway, type Logger } from '../../core/contracts';

export const MVU_ANALYSIS_STARTED_EVENT = 'mag_variable_update_started';
export const MVU_ANALYSIS_ENDED_EVENT = 'mag_variable_update_ended';

export const MVU_GATE_OBSERVE_WINDOW_MS = 5_000;
export const MVU_GATE_POLL_INTERVAL_MS = 2_000;
export const MVU_GATE_MAX_WAIT_MS = 240_000;
export const MVU_GATE_ENDED_SETTLE_MS = 250;
export const MVU_RERUN_DEBOUNCE_MS = 3_000;
export const MVU_GATE_OBSERVE_MISS_LIMIT = 3;

export type MvuGateReason =
  | 'mvu_absent'
  | 'observation_window_elapsed'
  | 'observation_bypassed'
  | 'analysis_ended'
  | 'poll_fallback'
  | 'timeout'
  | 'invalidated'
  | 'gate_error';

export interface MvuGateResult {
  readonly reason: MvuGateReason;
  readonly delayed: boolean;
  readonly suspended: boolean;
  readonly elapsedMs: number;
  readonly depth: number;
  readonly mergedIntoExisting: boolean;
}

export interface MvuGateStateSnapshot {
  readonly depth: number;
  readonly waiting: boolean;
  readonly phase: 'idle' | 'observe' | 'suspend';
  readonly rerunScheduled: boolean;
  readonly observeMissCount: number;
  readonly observeBypassed: boolean;
}

export interface MvuAnalysisGateOptions {
  readonly host: IHostGateway;
  readonly getWindow?: () => Record<string, unknown> | null;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly getIgnoreMvuUpdate?: () => boolean;
  readonly getLatestFloorKey?: () => string | null;
  readonly hasProcessedFloor?: (floorKey: string, includeOptimization: boolean) => boolean;
  readonly clearProcessedFloor?: (floorKey: string, includeOptimization: boolean) => void;
  /**
   * Rerun hook. `fillOnly: true` (set when "ignore MVU update" is on) means
   * the rerun must only re-run auto-fill — never content optimization
   * (master W5 parity: with ignore-MVU on, replacement already ran before
   * MVU parsing and is structurally excluded from the rerun).
   */
  readonly onRerun?: (options?: { readonly fillOnly?: boolean }) => void | Promise<void>;
  readonly observeWindowMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxWaitMs?: number;
  readonly endedSettleMs?: number;
  readonly rerunDebounceMs?: number;
  readonly observeMissLimit?: number;
  readonly setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
}

interface MvuLike {
  isDuringExtraAnalysis?: () => unknown;
}

interface PendingWait {
  readonly startedAt: number;
  phase: 'observe' | 'suspend';
  settled: boolean;
  readonly promise: Promise<MvuGateResult>;
  readonly resolve: (result: MvuGateResult) => void;
  windowTimer: ReturnType<typeof setTimeout> | null;
  pollTimer: ReturnType<typeof setTimeout> | null;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
  settleTimer: ReturnType<typeof setTimeout> | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Coordinates deferred execution of post-generation auto-fill / optimization
 * while MVU extra-model variable parsing is in flight.
 */
export class MvuAnalysisGate implements Disposable {
  private readonly host: IHostGateway;
  private readonly getWindow: (() => Record<string, unknown> | null) | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly getIgnoreMvuUpdate: (() => boolean) | undefined;
  private readonly getLatestFloorKey: (() => string | null) | undefined;
  private readonly hasProcessedFloor: ((floorKey: string, includeOptimization: boolean) => boolean) | undefined;
  private readonly clearProcessedFloor: ((floorKey: string, includeOptimization: boolean) => void) | undefined;
  private readonly onRerun: ((options?: { readonly fillOnly?: boolean }) => void | Promise<void>) | undefined;
  private readonly observeWindowMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxWaitMs: number;
  private readonly endedSettleMs: number;
  private readonly rerunDebounceMs: number;
  private readonly observeMissLimit: number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (handle: ReturnType<typeof setTimeout>) => void;

  private unsubscribers: Array<() => void> = [];
  private depth = 0;
  private pendingWait: PendingWait | null = null;
  private rerunTimer: ReturnType<typeof setTimeout> | null = null;
  private rerunFloorKey: string | null = null;
  private observeChatKey = '';
  private observeMissCount = 0;
  private disposed = false;

  constructor(options: MvuAnalysisGateOptions) {
    this.host = options.host;
    this.getWindow = options.getWindow;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.getIgnoreMvuUpdate = options.getIgnoreMvuUpdate;
    this.getLatestFloorKey = options.getLatestFloorKey;
    this.hasProcessedFloor = options.hasProcessedFloor;
    this.clearProcessedFloor = options.clearProcessedFloor;
    this.onRerun = options.onRerun;
    this.observeWindowMs = Math.max(0, options.observeWindowMs ?? MVU_GATE_OBSERVE_WINDOW_MS);
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? MVU_GATE_POLL_INTERVAL_MS);
    this.maxWaitMs = Math.max(10, options.maxWaitMs ?? MVU_GATE_MAX_WAIT_MS);
    this.endedSettleMs = Math.max(10, options.endedSettleMs ?? MVU_GATE_ENDED_SETTLE_MS);
    this.rerunDebounceMs = Math.max(0, options.rerunDebounceMs ?? MVU_RERUN_DEBOUNCE_MS);
    this.observeMissLimit = Math.max(1, Math.floor(options.observeMissLimit ?? MVU_GATE_OBSERVE_MISS_LIMIT));
    this.setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => globalThis.clearTimeout(handle));
  }

  attach(): () => void {
    this.detach();
    // Revive after a previous dispose() so a router stop/start cycle can re-attach cleanly.
    this.disposed = false;
    try {
      const unsubStarted = this.host.onHostEvent(MVU_ANALYSIS_STARTED_EVENT, () => {
        this.notifyStarted();
      });
      const unsubEnded = this.host.onHostEvent(MVU_ANALYSIS_ENDED_EVENT, () => {
        this.notifyEnded();
      });
      this.unsubscribers = [unsubStarted, unsubEnded];
    } catch (error: unknown) {
      this.logger.warn('[MvuAnalysisGate] Failed to attach MVU listeners:', error);
    }
    return () => this.detach();
  }

  detach(): void {
    const cleanups = this.unsubscribers;
    this.unsubscribers = [];
    for (const unsub of cleanups) {
      try {
        unsub();
      } catch {
        // Ignore host listener cleanup errors.
      }
    }
  }

  resolveMvuInstance(): MvuLike | null {
    try {
      const selfWin = this.getWindow
        ? this.getWindow()
        : (typeof window !== 'undefined' ? (window as unknown as Record<string, unknown>) : (globalThis as unknown as Record<string, unknown>));
      if (selfWin && isRecord(selfWin['Mvu'])) {
        return selfWin['Mvu'] as MvuLike;
      }
      const parentWin = selfWin && isRecord(selfWin['parent']) ? selfWin['parent'] : null;
      if (parentWin && parentWin !== selfWin && isRecord(parentWin['Mvu'])) {
        return parentWin['Mvu'] as MvuLike;
      }
    } catch {
      return null;
    }
    return null;
  }

  isMvuPresent(): boolean {
    const mvu = this.resolveMvuInstance();
    return Boolean(mvu && typeof mvu.isDuringExtraAnalysis === 'function');
  }

  isExtraAnalysisInProgress(): boolean {
    try {
      const mvu = this.resolveMvuInstance();
      if (!mvu || typeof mvu.isDuringExtraAnalysis !== 'function') return false;
      return mvu.isDuringExtraAnalysis() === true;
    } catch {
      return false;
    }
  }

  getState(): MvuGateStateSnapshot {
    return {
      depth: this.depth,
      waiting: Boolean(this.pendingWait && !this.pendingWait.settled),
      phase: this.pendingWait && !this.pendingWait.settled ? this.pendingWait.phase : 'idle',
      rerunScheduled: this.rerunTimer !== null,
      observeMissCount: this.observeMissCount,
      observeBypassed: this.isObservationBypassed(),
    };
  }

  resetChat(chatId?: string | null): void {
    this.observeChatKey = typeof chatId === 'string' ? chatId : '';
    this.observeMissCount = 0;
    if (this.rerunTimer !== null) {
      this.clearTimeoutFn(this.rerunTimer);
      this.rerunTimer = null;
    }
    this.rerunFloorKey = null;
    this.depth = 0;
    // A chat switch invalidates any in-flight settle wait: settle its promise
    // immediately so awaiters re-check their captured epoch and drop the old chat.
    this.cancelPendingWait('invalidated');
  }

  /** Settles (and clears timers for) any in-flight wait without disposing the gate. */
  cancelPendingWait(reason: MvuGateReason = 'invalidated'): void {
    const wait = this.pendingWait;
    if (wait && !wait.settled) {
      this.releaseWait(wait, reason);
    }
  }

  notifyStarted(): void {
    if (this.disposed) return;
    this.depth += 1;
    this.observeChatKey = '';
    this.observeMissCount = 0;
    const wait = this.pendingWait;
    if (wait && !wait.settled && wait.phase === 'observe') {
      this.enterSuspendPhase(wait);
    }
  }

  notifyEnded(): void {
    if (this.disposed) return;
    this.depth = Math.max(0, this.depth - 1);
    const wait = this.pendingWait;
    if (wait && !wait.settled) {
      if (!this.tryReleaseSuspended(wait, 'analysis_ended')) {
        if (wait.phase === 'suspend' && !wait.settled && wait.settleTimer === null) {
          wait.settleTimer = this.setTimeoutFn(() => {
            wait.settleTimer = null;
            this.tryReleaseSuspended(wait, 'analysis_ended');
          }, this.endedSettleMs);
        }
      }
    }
    this.scheduleRerunIfProcessed();
  }

  waitForSettle(): Promise<MvuGateResult> {
    let ownWait: PendingWait | null = null;
    try {
      if (this.disposed || !this.isMvuPresent()) {
        return Promise.resolve(this.buildResult(null, 'mvu_absent', false, false));
      }

      if (this.pendingWait && !this.pendingWait.settled) {
        return this.pendingWait.promise.then(result => ({
          ...result,
          mergedIntoExisting: true,
        }));
      }

      let resolveFn: ((result: MvuGateResult) => void) | null = null;
      const promise = new Promise<MvuGateResult>((resolve) => {
        resolveFn = resolve;
      });
      const wait: PendingWait = {
        startedAt: this.clock.now(),
        phase: 'observe',
        settled: false,
        promise,
        resolve: (result: MvuGateResult) => {
          resolveFn?.(result);
        },
        windowTimer: null,
        pollTimer: null,
        deadlineTimer: null,
        settleTimer: null,
      };
      ownWait = wait;
      this.pendingWait = wait;

      if (this.isExtraAnalysisInProgress()) {
        if (this.depth <= 0) this.depth = 1;
        this.enterSuspendPhase(wait);
      } else if (this.isObservationBypassed()) {
        if (this.pendingWait === wait) this.pendingWait = null;
        return Promise.resolve(this.buildResult(null, 'observation_bypassed', false, false));
      } else {
        wait.windowTimer = this.setTimeoutFn(() => {
          this.releaseWait(wait, 'observation_window_elapsed');
        }, this.observeWindowMs);
      }

      this.schedulePollTick(wait);
      return promise;
    } catch (error: unknown) {
      this.logger.warn('[MvuAnalysisGate] Gate error, failing open:', error);
      if (ownWait && !ownWait.settled) {
        this.releaseWait(ownWait, 'gate_error');
      }
      return Promise.resolve(this.buildResult(null, 'gate_error', false, false));
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detach();
    if (this.rerunTimer !== null) {
      this.clearTimeoutFn(this.rerunTimer);
      this.rerunTimer = null;
    }
    this.rerunFloorKey = null;
    const wait = this.pendingWait;
    if (wait && !wait.settled) {
      this.releaseWait(wait, 'gate_error');
    }
    this.depth = 0;
  }

  private currentChatKey(): string {
    return this.host.getChatId() ?? '';
  }

  private isObservationBypassed(): boolean {
    return this.observeMissCount >= this.observeMissLimit && this.observeChatKey === this.currentChatKey();
  }

  private noteObservationMiss(): void {
    const chatKey = this.currentChatKey();
    if (this.observeChatKey !== chatKey) {
      this.observeChatKey = chatKey;
      this.observeMissCount = 0;
    }
    this.observeMissCount += 1;
  }

  private buildResult(
    wait: PendingWait | null,
    reason: MvuGateReason,
    delayed: boolean,
    suspended: boolean,
  ): MvuGateResult {
    return {
      reason,
      delayed,
      suspended,
      elapsedMs: wait ? Math.max(0, this.clock.now() - wait.startedAt) : 0,
      depth: this.depth,
      mergedIntoExisting: false,
    };
  }

  private releaseWait(wait: PendingWait, reason: MvuGateReason): void {
    if (wait.settled) return;
    wait.settled = true;
    if (wait.windowTimer !== null) {
      this.clearTimeoutFn(wait.windowTimer);
      wait.windowTimer = null;
    }
    if (wait.pollTimer !== null) {
      this.clearTimeoutFn(wait.pollTimer);
      wait.pollTimer = null;
    }
    if (wait.deadlineTimer !== null) {
      this.clearTimeoutFn(wait.deadlineTimer);
      wait.deadlineTimer = null;
    }
    if (wait.settleTimer !== null) {
      this.clearTimeoutFn(wait.settleTimer);
      wait.settleTimer = null;
    }
    if (this.pendingWait === wait) {
      this.pendingWait = null;
    }
    if (reason === 'observation_window_elapsed') {
      this.noteObservationMiss();
    }
    wait.resolve(this.buildResult(wait, reason, true, wait.phase === 'suspend'));
  }

  private tryReleaseSuspended(wait: PendingWait, reason: MvuGateReason): boolean {
    if (wait.settled || wait.phase !== 'suspend') return false;
    if (this.depth > 0) return false;
    if (this.isExtraAnalysisInProgress()) return false;
    this.releaseWait(wait, reason);
    return true;
  }

  private enterSuspendPhase(wait: PendingWait): void {
    if (wait.settled || wait.phase === 'suspend') return;
    wait.phase = 'suspend';
    if (wait.windowTimer !== null) {
      this.clearTimeoutFn(wait.windowTimer);
      wait.windowTimer = null;
    }
    const remaining = this.maxWaitMs - (this.clock.now() - wait.startedAt);
    if (remaining <= 0) {
      this.releaseWait(wait, 'timeout');
      return;
    }
    wait.deadlineTimer = this.setTimeoutFn(() => {
      this.releaseWait(wait, 'timeout');
    }, remaining);
  }

  private schedulePollTick(wait: PendingWait): void {
    if (wait.settled) return;
    wait.pollTimer = this.setTimeoutFn(() => {
      wait.pollTimer = null;
      if (wait.settled) return;
      if (this.isExtraAnalysisInProgress()) {
        if (wait.phase === 'observe') {
          if (this.depth <= 0) this.depth = 1;
          this.enterSuspendPhase(wait);
        }
        this.schedulePollTick(wait);
        return;
      }
      if (wait.phase === 'suspend') {
        this.depth = 0;
        this.releaseWait(wait, 'poll_fallback');
        return;
      }
      this.schedulePollTick(wait);
    }, this.pollIntervalMs);
  }

  private scheduleRerunIfProcessed(): void {
    if (!this.onRerun || !this.getLatestFloorKey || !this.hasProcessedFloor) {
      return;
    }
    try {
      const floorKey = this.getLatestFloorKey();
      if (!floorKey) return;
      const includeOptimization = !(this.getIgnoreMvuUpdate?.() === true);
      if (!this.hasProcessedFloor(floorKey, includeOptimization)) {
        return;
      }
      if (this.rerunTimer !== null && this.rerunFloorKey === floorKey) {
        return;
      }
      if (this.rerunTimer !== null) {
        this.clearTimeoutFn(this.rerunTimer);
      }
      this.rerunFloorKey = floorKey;
      this.rerunTimer = this.setTimeoutFn(() => {
        this.rerunTimer = null;
        this.rerunFloorKey = null;
        // PR-17: with "ignore MVU update" on, only the fill record is
        // cleared and the rerun is fill-only — the optimization record is
        // preserved and `runOptimization` must not fire again.
        const rerunFillOnly = this.getIgnoreMvuUpdate?.() === true;
        const rerunIncludeOpt = !rerunFillOnly;
        try {
          this.clearProcessedFloor?.(floorKey, rerunIncludeOpt);
        } catch (error: unknown) {
          this.logger.warn('[MvuAnalysisGate] Failed to clear processed floor state:', error);
        }
        void Promise.resolve(this.onRerun?.({ fillOnly: rerunFillOnly })).catch((error: unknown) => {
          this.logger.warn('[MvuAnalysisGate] MVU rerun failed:', error);
        });
      }, this.rerunDebounceMs);
    } catch (error: unknown) {
      this.logger.warn('[MvuAnalysisGate] Failed to schedule MVU rerun:', error);
    }
  }
}
