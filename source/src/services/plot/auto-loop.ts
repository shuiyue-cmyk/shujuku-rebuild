/**
 * Auto-loop (自动循环) controller: bounded iterations, stop-on-error with
 * optional retries, pause/resume, generation-end trigger hook, abort epoch
 * guard, and status subscription.
 *
 * Every async boundary checks the epoch and active flag so a superseded or
 * aborted iteration can never mutate state or schedule the next turn.
 */

import type { AutoLoopState, AutoLoopStopReason } from '../../core/types/plot';
import { abortableDelay, logDebug } from '../../core/utils';

/** Legacy loop-tag validation: every comma-separated tag must appear in content. */
export function validateLoopTags(content: string, tags: string): boolean {
  if (!tags || !tags.trim()) return true;
  const tagList = tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
  if (tagList.length === 0) return true;
  for (const tag of tagList) {
    if (!String(content ?? '').includes(tag)) {
      logDebug(`[自动循环] Loop validation failed: missing tag "${tag}"`);
      return false;
    }
  }
  return true;
}

export function findMissingLoopTags(content: string, tags: string): string[] {
  if (!tags || !tags.trim()) return [];
  const source = String(content ?? '');
  return tags.split(/[,，]/).map((tag) => tag.trim()).filter((tag) => tag && !source.includes(tag));
}

export interface AutoLoopRunContext {
  iteration: number;
  epoch: number;
  signal: AbortSignal;
  state: AutoLoopState;
}

export interface AutoLoopIterationOutcome {
  status?: 'continue' | 'completed' | 'stop' | 'retry' | 'error';
  continueLoop?: boolean;
  awaitGenerationEnd?: boolean;
  stopReason?: AutoLoopStopReason;
  error?: string | null;
}

export type AutoLoopIterationResult =
  | AutoLoopIterationOutcome
  | boolean
  | string
  | void
  | null;

export type AutoLoopRunner = (
  context: AutoLoopRunContext,
) => Promise<AutoLoopIterationResult> | AutoLoopIterationResult;

export interface AutoLoopOptions {
  runIteration: AutoLoopRunner;
  /** Maximum iterations (default 10). Exceeding it stops with `stage_limit_reached`. */
  maxIterations?: number;
  /** When true (default) the first error stops the loop; when false retries up to `retryLimit`. */
  stopOnError?: boolean;
  /** Number of automatic retries when `stopOnError` is false (default 0). */
  retryLimit?: number;
  /** Delay between consecutive iterations in ms (default 0). */
  loopDelayMs?: number;
  /** Delay before an automatic retry in ms (default 3000). */
  retryDelayMs?: number;
  /** Total run duration in ms (0/undefined = off); exhausting it stops with `duration_reached`. */
  totalDurationMs?: number;
  /** Default loop tag list used by `handleGenerationEnd` when event omits it. */
  loopTags?: string;
  now?: () => number;
  onStatusChange?: (event: AutoLoopStatusEvent) => void;
}

export interface AutoLoopGenerationEndEvent {
  epoch?: number;
  chatIdentity?: string;
  taskId?: string;
  content?: string;
  loopTags?: string;
  aborted?: boolean;
}

export type AutoLoopStatusType =
  | 'started'
  | 'iteration_started'
  | 'iteration_completed'
  | 'awaiting_generation'
  | 'generation_ended'
  | 'retry_scheduled'
  | 'paused'
  | 'resumed'
  | 'stopped';

export interface AutoLoopStatusEvent {
  type: AutoLoopStatusType;
  epoch: number;
  state: AutoLoopState;
  reason?: AutoLoopStopReason;
  error?: string;
}

type AutoLoopPhase = 'idle' | 'running' | 'awaiting_generation' | 'paused' | 'stopped';

interface NormalizedOutcome {
  kind: 'continue' | 'complete' | 'stop' | 'error' | 'retry';
  stopReason?: AutoLoopStopReason;
  error?: string;
  awaitGenerationEnd: boolean;
}

function createInitialState(): AutoLoopState {
  return {
    enabled: false,
    active: false,
    currentIteration: 0,
    retryCount: 0,
    startedAt: null,
    deadlineAt: null,
    lastRunAt: null,
    stopReason: null,
    lastError: null,
  };
}

function formatError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message ? message : String(error ?? '自动循环执行失败。');
}

function normalizeOutcome(raw: AutoLoopIterationResult): NormalizedOutcome {
  if (raw === undefined || raw === null || raw === true) {
    return { kind: 'continue', awaitGenerationEnd: false };
  }
  if (raw === false) return { kind: 'complete', stopReason: 'completed', awaitGenerationEnd: false };
  if (typeof raw === 'string') {
    return raw.trim()
      ? { kind: 'error', error: raw.trim(), awaitGenerationEnd: false }
      : { kind: 'continue', awaitGenerationEnd: false };
  }
  const record = raw as AutoLoopIterationOutcome;
  const awaitGenerationEnd = record.awaitGenerationEnd === true;
  if (record.status === 'completed') {
    return { kind: 'complete', stopReason: record.stopReason ?? 'completed', awaitGenerationEnd: false };
  }
  if (record.status === 'stop') {
    return { kind: 'stop', stopReason: record.stopReason ?? 'manual', awaitGenerationEnd: false };
  }
  if (record.status === 'retry') {
    return { kind: 'retry', error: record.error ?? undefined, awaitGenerationEnd };
  }
  if (record.status === 'error' || record.error) {
    return { kind: 'error', error: record.error ?? undefined, awaitGenerationEnd };
  }
  if (record.continueLoop === false) {
    return { kind: 'complete', stopReason: record.stopReason ?? 'completed', awaitGenerationEnd: false };
  }
  return { kind: 'continue', stopReason: record.stopReason, awaitGenerationEnd };
}

export class AutoLoopController {
  private readonly options: AutoLoopOptions;
  private readonly maxIterations: number;
  private readonly stopOnError: boolean;
  private readonly retryLimit: number;
  private readonly loopDelayMs: number;
  private readonly retryDelayMs: number;
  private readonly totalDurationMs: number;
  private readonly now: () => number;

  private state: AutoLoopState = createInitialState();
  private phase: AutoLoopPhase = 'idle';
  private epoch = 0;
  private controller: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private inFlightIteration: number | null = null;
  private chatIdentity: string | undefined;
  private taskId: string | undefined;
  private readonly listeners = new Set<(event: AutoLoopStatusEvent) => void>();

  constructor(options: AutoLoopOptions) {
    if (!options || typeof options.runIteration !== 'function') {
      throw new Error('AutoLoopController requires a runIteration function.');
    }
    this.options = options;
    const maxIterations = Number(options.maxIterations ?? 10);
    this.maxIterations = Number.isFinite(maxIterations) ? Math.max(0, Math.floor(maxIterations)) : 10;
    this.stopOnError = options.stopOnError !== false;
    const retryLimit = Number(options.retryLimit ?? 0);
    this.retryLimit = Number.isFinite(retryLimit) ? Math.max(0, Math.floor(retryLimit)) : 0;
    const loopDelayMs = Number(options.loopDelayMs ?? 0);
    this.loopDelayMs = Number.isFinite(loopDelayMs) ? Math.max(0, loopDelayMs) : 0;
    const retryDelayMs = Number(options.retryDelayMs ?? 3000);
    this.retryDelayMs = Number.isFinite(retryDelayMs) ? Math.max(0, retryDelayMs) : 3000;
    const totalDurationMs = Number(options.totalDurationMs ?? 0);
    this.totalDurationMs = Number.isFinite(totalDurationMs) ? Math.max(0, totalDurationMs) : 0;
    this.now = options.now ?? (() => Date.now());
  }

  getState(): AutoLoopState {
    return { ...this.state };
  }

  getPhase(): AutoLoopPhase {
    return this.phase;
  }

  getEpoch(): number {
    return this.epoch;
  }

  subscribe(listener: (event: AutoLoopStatusEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Starts a fresh loop run and awaits until it suspends (await-generation), pauses, or stops. */
  async start(identity: { chatIdentity?: string; taskId?: string } = {}): Promise<void> {
    if (this.phase === 'running' || this.phase === 'awaiting_generation') {
      await this.loopPromise;
      return;
    }
    this.chatIdentity = identity.chatIdentity;
    this.taskId = identity.taskId;
    this.epoch += 1;
    const epoch = this.epoch;
    this.controller = new AbortController();
    this.inFlightIteration = null;
    const startedAt = this.now();
    this.state = {
      enabled: true,
      active: true,
      currentIteration: 0,
      retryCount: 0,
      startedAt,
      deadlineAt: this.totalDurationMs > 0 ? startedAt + this.totalDurationMs : null,
      lastRunAt: null,
      stopReason: null,
      lastError: null,
    };
    this.phase = 'running';
    this.emit('started');
    await this.trackLoop(this.runLoop(epoch));
  }

  /** Pauses an active loop, aborting the in-flight iteration (late results are ignored). */
  pause(reason: AutoLoopStopReason = 'manual'): void {
    if (this.phase !== 'running' && this.phase !== 'awaiting_generation') return;
    if (this.inFlightIteration !== null) {
      this.state.currentIteration = Math.max(0, Math.min(this.state.currentIteration, this.inFlightIteration - 1));
      this.inFlightIteration = null;
    }
    this.epoch += 1;
    this.controller?.abort();
    this.controller = null;
    this.phase = 'paused';
    this.state = { ...this.state, active: false, stopReason: reason };
    this.emit('paused', reason);
  }

  /** Resumes a manually paused loop; terminal stop reasons cannot be resumed. */
  async resume(): Promise<void> {
    if (this.phase === 'running' || this.phase === 'awaiting_generation') {
      await this.loopPromise;
      return;
    }
    if (this.phase === 'idle') {
      await this.start({ chatIdentity: this.chatIdentity, taskId: this.taskId });
      return;
    }
    if (!this.state.enabled) return;
    if (this.state.stopReason !== null && this.state.stopReason !== 'manual') return;
    this.epoch += 1;
    const epoch = this.epoch;
    this.controller = new AbortController();
    this.inFlightIteration = null;
    this.state = { ...this.state, active: true, stopReason: null, lastError: null };
    this.phase = 'running';
    this.emit('resumed');
    await this.trackLoop(this.runLoop(epoch));
  }

  stop(reason: AutoLoopStopReason = 'manual'): void {
    this.finish(reason);
  }

  disable(): void {
    this.finish('disabled');
  }

  /**
   * Generation-end trigger hook. While awaiting a host generation, validates
   * epoch/identity/loop tags and resumes the loop; returns false when ignored.
   */
  async handleGenerationEnd(event: AutoLoopGenerationEndEvent = {}): Promise<boolean> {
    if (this.phase !== 'awaiting_generation') return false;
    if (event.epoch !== undefined && event.epoch !== this.epoch) return false;
    if (event.chatIdentity !== undefined && this.chatIdentity !== undefined && event.chatIdentity !== this.chatIdentity) return false;
    if (event.taskId !== undefined && this.taskId !== undefined && event.taskId !== this.taskId) return false;
    if (event.aborted === true) {
      this.finish('manual');
      return true;
    }

    const loopTags = event.loopTags ?? this.options.loopTags ?? '';
    if (event.content !== undefined && loopTags.trim()) {
      const missing = findMissingLoopTags(event.content, loopTags);
      if (missing.length > 0) {
        const error = `循环标签缺失：${missing.join('、')}`;
        this.state.lastError = error;
        this.finish('error', error);
        return true;
      }
    }
    const epoch = this.epoch;
    this.controller = new AbortController();
    this.inFlightIteration = null;
    this.phase = 'running';
    this.emit('generation_ended');
    await this.trackLoop(this.runLoop(epoch));
    return true;
  }

  /** Alias for embedders that wire a host `GENERATION_ENDED` listener. */
  onGenerationEnd(event: AutoLoopGenerationEndEvent = {}): Promise<boolean> {
    return this.handleGenerationEnd(event);
  }

  private trackLoop(promise: Promise<void>): Promise<void> {
    this.loopPromise = promise;
    const clear = (): void => {
      if (this.loopPromise === promise) this.loopPromise = null;
    };
    promise.then(clear, clear);
    return promise;
  }

  private isStale(epoch: number): boolean {
    if (epoch !== this.epoch) return true;
    if (!this.state.active) return true;
    if (this.controller?.signal.aborted) return true;
    return false;
  }

  private async runLoop(epoch: number): Promise<void> {
    while (true) {
      if (this.isStale(epoch)) return;
      if (this.state.deadlineAt !== null && this.now() >= this.state.deadlineAt) {
        this.finish('duration_reached');
        return;
      }
      if (this.state.currentIteration >= this.maxIterations) {
        this.finish('stage_limit_reached');
        return;
      }
      this.state.currentIteration += 1;
      const iteration = this.state.currentIteration;
      this.state.lastRunAt = this.now();
      this.emit('iteration_started');

      const outcome = await this.executeIterationWithRetry(epoch, iteration);
      if (!outcome || this.isStale(epoch)) return;

      if (outcome.kind === 'complete') {
        this.finish(outcome.stopReason ?? 'completed');
        return;
      }
      if (outcome.kind === 'stop') {
        this.finish(outcome.stopReason ?? 'manual', outcome.error);
        return;
      }
      if (outcome.kind === 'error' || outcome.kind === 'retry') {
        // Unreachable: retries are resolved inside executeIterationWithRetry.
        this.finish('error', outcome.error);
        return;
      }
      if (outcome.awaitGenerationEnd) {
        this.phase = 'awaiting_generation';
        this.emit('iteration_completed');
        this.emit('awaiting_generation');
        return;
      }
      this.emit('iteration_completed');
      if (this.isStale(epoch)) return;
      if (this.loopDelayMs > 0) {
        await abortableDelay(this.loopDelayMs, this.controller?.signal);
        if (this.isStale(epoch)) return;
      }
    }
  }

  private async executeIterationWithRetry(epoch: number, iteration: number): Promise<NormalizedOutcome | null> {
    const signal = this.controller?.signal;
    if (!signal) return null;
    this.inFlightIteration = iteration;
    const clearInFlight = (): void => {
      if (this.inFlightIteration === iteration) this.inFlightIteration = null;
    };
    while (true) {
      if (this.isStale(epoch)) {
        clearInFlight();
        return null;
      }
      let outcome: NormalizedOutcome;
      try {
        const raw = await this.options.runIteration({
          iteration,
          epoch,
          signal,
          state: this.getState(),
        });
        outcome = normalizeOutcome(raw);
      } catch (error) {
        if (this.isStale(epoch)) {
          clearInFlight();
          return null;
        }
        outcome = { kind: 'error', error: formatError(error), awaitGenerationEnd: false };
      }
      if (this.isStale(epoch)) {
        clearInFlight();
        return null;
      }

      const isFailure = outcome.kind === 'error' || outcome.kind === 'retry';
      if (!isFailure) {
        clearInFlight();
        return outcome;
      }

      const errorText = outcome.error || '自动循环执行失败。';
      this.state.lastError = errorText;
      const canRetry = !this.stopOnError && this.state.retryCount < this.retryLimit;
      if (canRetry) {
        this.state.retryCount += 1;
        this.emit('retry_scheduled', undefined, errorText);
        if (this.isStale(epoch)) {
          clearInFlight();
          return null;
        }
        await abortableDelay(this.retryDelayMs, signal);
        if (this.isStale(epoch)) {
          clearInFlight();
          return null;
        }
        continue;
      }
      clearInFlight();
      const terminalReason: AutoLoopStopReason = !this.stopOnError && this.retryLimit > 0
        && this.state.retryCount >= this.retryLimit
        ? 'retry_exhausted'
        : 'error';
      return { kind: 'stop', stopReason: terminalReason, error: errorText, awaitGenerationEnd: false };
    }
  }

  private finish(reason: AutoLoopStopReason, error?: string): void {
    if (this.phase === 'stopped' && this.state.stopReason === reason) return;
    this.epoch += 1;
    this.controller?.abort();
    this.controller = null;
    this.inFlightIteration = null;
    this.phase = 'stopped';
    this.state = {
      ...this.state,
      enabled: false,
      active: false,
      stopReason: reason,
      ...(error !== undefined ? { lastError: error } : {}),
    };
    this.emit('stopped', reason, error);
  }

  private emit(type: AutoLoopStatusType, reason?: AutoLoopStopReason, error?: string): void {
    const event: AutoLoopStatusEvent = {
      type,
      epoch: this.epoch,
      state: this.getState(),
      ...(reason !== undefined ? { reason } : {}),
      ...(error !== undefined ? { error } : {}),
    };
    try {
      this.options.onStatusChange?.(event);
    } catch {
      // Status listeners must not break loop transitions.
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber failures.
      }
    }
  }
}

export function createAutoLoopController(options: AutoLoopOptions): AutoLoopController {
  return new AutoLoopController(options);
}
