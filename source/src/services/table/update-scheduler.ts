/**
 * Floor-based auto-update scheduling: debounced trigger checks, serialized
 * execution (never overlapping), chat-change epoch invalidation and
 * skip-floor / token-threshold gating.
 *
 * The scheduler owns timing and cancellation only; the actual fill run is
 * injected via `runUpdate` and receives an AbortSignal bound to the chat epoch.
 */
import { AUTO_UPDATE_FLOOR_INCREASE_DELAY_MS, NEW_MESSAGE_DEBOUNCE_MS } from '../../core/constants';
import type { ChatMessage } from '../../core/types/host';
import { getTableSheets, type TableDatabase } from '../../core/types/table';
import { createAbortError, isAbortError } from '../../core/utils/abort';
import { createSerialQueue, type SerialQueue } from '../../core/utils/concurrency';
import { estimateTokens } from '../../core/utils/token-estimate';
import { isAiFloorMessage } from '../../data/storage/chat-history';
import {
  resolveTableFillScheduleSettings,
  type TableFillScheduleSettings,
} from './update-orchestrator';

// ─── Trigger evaluation ────────────────────────────────────────────────────

export type AutoUpdateSkipReason =
  | 'ready'
  | 'auto_update_disabled'
  | 'chat_too_short'
  | 'no_tables'
  | 'no_triggered_sheets'
  | 'below_token_threshold';

export type AutoUpdateSheetSkipReason = 'opt_out' | 'disabled_threshold' | 'below_frequency' | 'no_gap';

export interface AutoUpdateSheetDecision {
  sheetKey: string;
  sheetName: string;
  updateFrequency: number;
  contextDepth: number;
  skipFloors: number;
  lastFilledAiFloor: number;
  unrecordedFloors: number;
  shouldUpdate: boolean;
  skipReason?: AutoUpdateSheetSkipReason;
}

export interface AutoUpdateTriggerInput {
  chat: readonly ChatMessage[];
  database: TableDatabase | null | undefined;
  settings?: Partial<TableFillScheduleSettings>;
  defaults?: Partial<TableFillScheduleSettings>;
  lastFilledAiFloorBySheet?: Record<string, number>;
  aiMessageIndices?: readonly number[];
}

export interface AutoUpdateTriggerEvaluation {
  shouldRun: boolean;
  reason: AutoUpdateSkipReason;
  settings: TableFillScheduleSettings;
  totalAiFloors: number;
  targetFloor: number;
  aiMessageIndices: number[];
  effectiveAiMessageIndices: number[];
  targetMessageIndex: number;
  unrecordedTokenEstimate: number;
  tokenThreshold: number;
  triggeredSheetKeys: string[];
  sheets: AutoUpdateSheetDecision[];
}

function resolveChatAiIndices(chat: readonly ChatMessage[], explicit?: readonly number[]): number[] {
  if (Array.isArray(explicit)) {
    const unique = new Set<number>();
    for (const value of explicit) if (Number.isInteger(value) && value >= 0) unique.add(value);
    return [...unique].sort((left, right) => left - right);
  }
  const indices: number[] = [];
  chat.forEach((message, index) => {
    if (isAiFloorMessage(message)) indices.push(index);
  });
  return indices;
}

/**
 * Evaluates whether an auto update should run:
 * - per sheet: `updateFrequency === 0` opts out, `contextDepth` falls back to
 *   `autoUpdateThreshold`, unrecorded floors after skip floors must reach frequency;
 * - global token gate: unrecorded AI text must reach `autoUpdateTokenThreshold`
 *   when that threshold is positive.
 */
export function evaluateAutoUpdateTrigger(input: AutoUpdateTriggerInput): AutoUpdateTriggerEvaluation {
  const settings = resolveTableFillScheduleSettings(input.defaults, input.settings);
  const chat = Array.isArray(input.chat) ? input.chat : [];
  const aiMessageIndices = resolveChatAiIndices(chat, input.aiMessageIndices);
  const totalAiFloors = aiMessageIndices.length;
  const targetMessageIndex = totalAiFloors > 0 ? aiMessageIndices[totalAiFloors - 1] : -1;
  const targetFloor = Math.max(0, totalAiFloors - settings.skipUpdateFloors);

  const base = {
    settings,
    totalAiFloors,
    targetFloor,
    aiMessageIndices,
    effectiveAiMessageIndices: aiMessageIndices.slice(),
    targetMessageIndex,
    unrecordedTokenEstimate: 0,
    tokenThreshold: settings.autoUpdateTokenThreshold,
    triggeredSheetKeys: [] as string[],
    sheets: [] as AutoUpdateSheetDecision[],
  };

  if (!settings.autoUpdateEnabled) return { ...base, shouldRun: false, reason: 'auto_update_disabled' };
  if (chat.length < 2 || totalAiFloors === 0) return { ...base, shouldRun: false, reason: 'chat_too_short' };

  const entries = getTableSheets(input.database);
  if (entries.length === 0) return { ...base, shouldRun: false, reason: 'no_tables' };

  const sheets: AutoUpdateSheetDecision[] = [];
  const unrecordedMessageIndices = new Set<number>();
  const minSkip = entries.reduce((min, entry) => {
    const rawSkip = Number.isFinite(entry.sheet.updateConfig?.skipFloors) ? Number(entry.sheet.updateConfig?.skipFloors) : -1;
    const skip = Math.max(0, rawSkip === -1 ? settings.skipUpdateFloors : rawSkip);
    return Math.min(min, skip);
  }, settings.skipUpdateFloors);

  for (const { sheetKey, sheet } of entries) {
    const config = sheet.updateConfig ?? ({} as NonNullable<typeof sheet.updateConfig>);
    const rawDepth = Number.isFinite(config.contextDepth) ? Number(config.contextDepth) : -1;
    const rawFrequency = Number.isFinite(config.updateFrequency) ? Number(config.updateFrequency) : -1;
    const rawSkip = Number.isFinite(config.skipFloors) ? Number(config.skipFloors) : -1;
    const frequency = rawFrequency === -1 ? settings.autoUpdateFrequency : rawFrequency;
    const skipFloors = Math.max(0, rawSkip === -1 ? settings.skipUpdateFloors : rawSkip);
    const contextDepth = (rawDepth === -1 || rawDepth === 0) ? settings.autoUpdateThreshold : Math.max(0, rawDepth);
    const effective = skipFloors > 0
      ? aiMessageIndices.slice(0, Math.max(0, totalAiFloors - skipFloors))
      : aiMessageIndices;
    const rawLastFilled = Number(input.lastFilledAiFloorBySheet?.[sheetKey] ?? 0);
    const lastFilled = Number.isFinite(rawLastFilled) ? Math.max(0, Math.trunc(rawLastFilled)) : 0;
    const unrecordedFloors = Math.max(0, effective.length - lastFilled);

    let shouldUpdate = true;
    let skipReason: AutoUpdateSheetSkipReason | undefined;
    if (frequency <= 0) {
      shouldUpdate = false;
      skipReason = 'opt_out';
    } else if (contextDepth <= 0) {
      shouldUpdate = false;
      skipReason = 'disabled_threshold';
    } else if (unrecordedFloors < frequency) {
      shouldUpdate = false;
      skipReason = unrecordedFloors <= 0 ? 'no_gap' : 'below_frequency';
    }
    if (shouldUpdate) {
      for (let ordinal = lastFilled; ordinal < effective.length; ordinal += 1) {
        unrecordedMessageIndices.add(effective[ordinal]);
      }
    }
    sheets.push({
      sheetKey,
      sheetName: sheet.name || sheetKey,
      updateFrequency: frequency,
      contextDepth,
      skipFloors,
      lastFilledAiFloor: lastFilled,
      unrecordedFloors,
      shouldUpdate,
      ...(skipReason ? { skipReason } : {}),
    });
  }

  const effectiveAiMessageIndices = minSkip > 0
    ? aiMessageIndices.slice(0, Math.max(0, totalAiFloors - minSkip))
    : aiMessageIndices.slice();
  const triggeredSheetKeys = sheets.filter(sheet => sheet.shouldUpdate).map(sheet => sheet.sheetKey);
  let unrecordedTokenEstimate = 0;
  for (const index of unrecordedMessageIndices) {
    const message = chat[index];
    if (!message || typeof message !== 'object') continue;
    unrecordedTokenEstimate += estimateTokens(String(message.mes ?? ''));
  }

  if (triggeredSheetKeys.length === 0) {
    return {
      ...base,
      effectiveAiMessageIndices,
      unrecordedTokenEstimate,
      sheets,
      shouldRun: false,
      reason: 'no_triggered_sheets',
    };
  }
  if (settings.autoUpdateTokenThreshold > 0 && unrecordedTokenEstimate < settings.autoUpdateTokenThreshold) {
    return {
      ...base,
      effectiveAiMessageIndices,
      unrecordedTokenEstimate,
      sheets,
      triggeredSheetKeys,
      shouldRun: false,
      reason: 'below_token_threshold',
    };
  }
  return {
    ...base,
    effectiveAiMessageIndices,
    unrecordedTokenEstimate,
    sheets,
    triggeredSheetKeys,
    shouldRun: true,
    reason: 'ready',
  };
}

// ─── Scheduler ─────────────────────────────────────────────────────────────

export type SchedulerRunReason = 'floor_increase' | 'generation_ended' | 'manual_trigger';

export interface TableSchedulerRunContext {
  reason: SchedulerRunReason;
  trigger: AutoUpdateTriggerEvaluation;
  signal: AbortSignal;
  chatEpoch: number;
  targetMessageIndex: number;
  settings: TableFillScheduleSettings;
}

export type TableSchedulerEventKind =
  | 'debounce_scheduled'
  | 'trigger_skipped'
  | 'run_queued'
  | 'run_start'
  | 'run_completed'
  | 'run_failed'
  | 'run_cancelled_stale'
  | 'chat_changed';

export interface TableSchedulerEvent {
  kind: TableSchedulerEventKind;
  chatEpoch: number;
  timestamp: number;
  reason?: string;
  message?: string;
  error?: string;
  trigger?: AutoUpdateTriggerEvaluation;
  result?: unknown;
}

export interface TableUpdateSchedulerOptions {
  runUpdate: (context: TableSchedulerRunContext) => Promise<unknown> | unknown;
  getChat: () => readonly ChatMessage[];
  getSettings?: () => Partial<TableFillScheduleSettings>;
  defaults?: Partial<TableFillScheduleSettings>;
  loadDatabase?: () => Promise<TableDatabase | null | undefined> | TableDatabase | null | undefined;
  getLastFilledAiFloorBySheet?: () => Promise<Record<string, number>> | Record<string, number>;
  onEvent?: (event: TableSchedulerEvent) => void;
  onError?: (error: unknown, context: { chatEpoch: number; reason?: string }) => void;
  debounceMs?: number;
  floorIncreaseDelayMs?: number;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? '').trim() || '未知错误';
}

export class TableUpdateScheduler {
  private readonly options: TableUpdateSchedulerOptions;
  private readonly queue: SerialQueue = createSerialQueue();
  private epoch = 0;
  private debounceHandle: unknown = null;
  private pendingReason: SchedulerRunReason | null = null;
  private pendingEpoch = 0;
  private activeController: AbortController | null = null;
  private disposed = false;
  private active = false;

  constructor(options: TableUpdateSchedulerOptions) {
    this.options = options;
  }

  get chatEpoch(): number {
    return this.epoch;
  }

  get isRunning(): boolean {
    return this.active;
  }

  get pending(): number {
    return this.queue.pending;
  }

  private get now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private get debounceMs(): number {
    return Math.max(0, Number(this.options.debounceMs ?? NEW_MESSAGE_DEBOUNCE_MS) || 0);
  }

  private get floorIncreaseDelayMs(): number {
    return Math.max(0, Number(this.options.floorIncreaseDelayMs ?? AUTO_UPDATE_FLOOR_INCREASE_DELAY_MS) || 0);
  }

  private emit(event: Omit<TableSchedulerEvent, 'chatEpoch' | 'timestamp'> & { chatEpoch?: number }): void {
    if (!this.options.onEvent) return;
    try {
      this.options.onEvent({
        ...event,
        chatEpoch: event.chatEpoch ?? this.epoch,
        timestamp: this.now,
      });
    } catch {
      // Observers must not break scheduling.
    }
  }

  private isStale(capturedEpoch: number): boolean {
    return this.disposed || capturedEpoch !== this.epoch;
  }

  private clearDebounceTimer(): void {
    if (this.debounceHandle === null) return;
    const handle = this.debounceHandle;
    this.debounceHandle = null;
    try {
      if (this.options.clearTimer) this.options.clearTimer(handle);
      else clearTimeout(handle as ReturnType<typeof setTimeout>);
    } catch {
      // Timer already fired or was cleared by the host.
    }
  }

  private clearDebounce(): void {
    this.clearDebounceTimer();
    this.pendingReason = null;
  }

  private scheduleDebounced(reason: SchedulerRunReason, delayMs: number): void {
    if (this.disposed) return;
    this.clearDebounceTimer();
    this.pendingReason = reason;
    this.pendingEpoch = this.epoch;
    const waitMs = Math.max(0, Number.isFinite(delayMs) ? delayMs : 0);
    const schedule = this.options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
    this.debounceHandle = schedule(() => {
      this.debounceHandle = null;
      const pendingReason = this.pendingReason ?? reason;
      const capturedEpoch = this.pendingEpoch;
      this.pendingReason = null;
      if (this.disposed) return;
      void this.enqueueCheck(pendingReason, capturedEpoch);
    }, waitMs);
    this.emit({ kind: 'debounce_scheduled', reason, message: `已安排在 ${waitMs}ms 后检查自动更新。` });
  }

  /** Debounced trigger after a new AI floor appears. */
  onFloorIncrease(reason: SchedulerRunReason = 'floor_increase'): void {
    this.scheduleDebounced(reason, this.floorIncreaseDelayMs);
  }

  /** Debounced trigger for lighter chat-change events (e.g. generation ended). */
  notifyChange(reason: SchedulerRunReason = 'generation_ended'): void {
    this.scheduleDebounced(reason, this.debounceMs);
  }

  /** Runs the pending debounced check immediately (if any). */
  flushDebounce(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.debounceHandle === null && this.pendingReason === null) return Promise.resolve(false);
    const reason = this.pendingReason ?? 'floor_increase';
    const epoch = this.pendingEpoch;
    this.clearDebounce();
    return this.enqueueCheck(reason, epoch);
  }

  /** Bypasses the debounce and enqueues a check immediately. */
  triggerNow(reason: SchedulerRunReason = 'manual_trigger'): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    this.clearDebounce();
    return this.enqueueCheck(reason, this.epoch);
  }

  /**
   * Invalidates the current chat epoch: aborts the active fill run, cancels
   * the debounce timer and causes already-queued checks to be dropped.
   */
  onChatChanged(): void {
    this.epoch += 1;
    this.clearDebounce();
    const controller = this.activeController;
    if (controller && !controller.signal.aborted) {
      try {
        controller.abort(createAbortError('聊天已切换，旧填表任务已取消。'));
      } catch {
        controller.abort();
      }
    }
    this.emit({ kind: 'chat_changed', message: `聊天已切换，当前 epoch=${this.epoch}。` });
  }

  /** Waits for all queued checks/runs to settle. */
  waitForIdle(): Promise<void> {
    return this.queue.whenIdle();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.epoch += 1;
    this.clearDebounce();
    const controller = this.activeController;
    this.activeController = null;
    if (controller && !controller.signal.aborted) {
      try {
        controller.abort(createAbortError('调度器已销毁。'));
      } catch {
        controller.abort();
      }
    }
    this.emit({ kind: 'chat_changed', message: '调度器已销毁。' });
  }

  private enqueueCheck(reason: SchedulerRunReason, capturedEpoch: number): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    this.emit({ kind: 'run_queued', reason });
    return this.queue.run(async () => {
      if (this.isStale(capturedEpoch)) {
        this.emit({ kind: 'run_cancelled_stale', reason, message: '聊天已切换，丢弃过期的调度检查。' });
        return false;
      }
      return this.executeCheck(reason, capturedEpoch);
    });
  }

  private async executeCheck(reason: SchedulerRunReason, capturedEpoch: number): Promise<boolean> {
    let settings: TableFillScheduleSettings;
    let chat: readonly ChatMessage[];
    let database: TableDatabase | null | undefined;
    let lastFilled: Record<string, number>;
    try {
      settings = resolveTableFillScheduleSettings(this.options.defaults, this.options.getSettings?.());
      chat = this.options.getChat() ?? [];
      database = this.options.loadDatabase ? await this.options.loadDatabase() : null;
      if (this.isStale(capturedEpoch)) {
        this.emit({ kind: 'run_cancelled_stale', reason, message: '加载表格数据期间聊天已切换。' });
        return false;
      }
      lastFilled = this.options.getLastFilledAiFloorBySheet
        ? await this.options.getLastFilledAiFloorBySheet()
        : {};
      if (this.isStale(capturedEpoch)) {
        this.emit({ kind: 'run_cancelled_stale', reason, message: '读取填表进度期间聊天已切换。' });
        return false;
      }
    } catch (error) {
      const message = errorMessage(error);
      this.emit({ kind: 'run_failed', reason, error: message });
      try {
        this.options.onError?.(error, { chatEpoch: capturedEpoch, reason });
      } catch {
        // Ignore observer errors.
      }
      return false;
    }

    const trigger = evaluateAutoUpdateTrigger({ chat, database, settings, lastFilledAiFloorBySheet: lastFilled });
    if (!trigger.shouldRun) {
      this.emit({
        kind: 'trigger_skipped',
        reason: trigger.reason,
        trigger,
        message: `跳过自动更新：${trigger.reason}`,
      });
      return false;
    }

    const controller = new AbortController();
    this.activeController = controller;
    this.active = true;
    this.emit({
      kind: 'run_start',
      reason,
      trigger,
      message: `开始自动更新（${trigger.triggeredSheetKeys.length} 张表）。`,
    });
    try {
      const result = await this.options.runUpdate({
        reason,
        trigger,
        signal: controller.signal,
        chatEpoch: capturedEpoch,
        targetMessageIndex: trigger.targetMessageIndex,
        settings: trigger.settings,
      });
      if (this.isStale(capturedEpoch)) {
        this.emit({ kind: 'run_cancelled_stale', reason, message: '填表运行期间聊天已切换，结果已作废。' });
        return false;
      }
      this.emit({ kind: 'run_completed', reason, trigger, result });
      return true;
    } catch (error) {
      if (this.isStale(capturedEpoch)) {
        this.emit({
          kind: 'run_cancelled_stale',
          reason,
          error: errorMessage(error),
          message: isAbortError(error) ? '旧填表任务已随聊天切换取消。' : '填表运行期间聊天已切换，结果已作废。',
        });
        return false;
      }
      const message = errorMessage(error);
      this.emit({ kind: 'run_failed', reason, trigger, error: message });
      try {
        this.options.onError?.(error, { chatEpoch: capturedEpoch, reason });
      } catch {
        // Ignore observer errors.
      }
      return false;
    } finally {
      if (this.activeController === controller) this.activeController = null;
      this.active = false;
    }
  }
}
