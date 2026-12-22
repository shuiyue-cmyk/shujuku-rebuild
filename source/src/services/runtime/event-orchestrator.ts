/**
 * Host event orchestration: chat rebuild debounce, generation-end auto-fill,
 * content optimization auto-run, mutation refresh and auto-loop continuation.
 *
 * Pure service-layer controller; every side effect goes through an injected port
 * or the runtime state store.
 */

import type { HostEventBus } from '../../core/host/events';
import { createHostEventBus } from '../../core/host/events';
import { getSillyTavernContext } from '../../core/host/bridge';
import type { ChatMessage } from '../../core/types/host';
import type { AutoLoopState, FlightModeState } from '../../core/types/plot';
import type { TableDatabase } from '../../core/types/table';
import { logWarn } from '../../core/utils/logger';
import type { ChatGateway } from '../../data/gateways/chat-gateway';
import { replayFramesToFloorDetailed, type SqlReplayApplier } from '../table/frame-replay';
import { getLatestAiMessageIndex } from '../table/table-history';
import type { SendLeaseManager } from './send-lease';
import type { SettingsService } from './settings-service';
import { createInitialUpdateProgress, type RuntimeStateStore } from './state-store';
import {
  createPromptTemplateContextFromChat,
  createPromptTemplateProcessor,
} from './template-vars';

export interface EventOrchestratorTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface AutoUpdateSchedulerPort {
  triggerNow(reason?: string): Promise<boolean> | boolean;
  onChatChanged(): void;
  dispose?(): void;
}

export interface AutoLoopGenerationPort {
  handleGenerationEnd(event: {
    epoch?: number;
    chatIdentity?: string;
    taskId?: string;
    content?: string;
    loopTags?: string;
    aborted?: boolean;
  }): Promise<boolean> | boolean;
  subscribe?(listener: (event: { type: string; state: AutoLoopState }) => void): () => void;
  stop?(reason?: string): void;
}

export interface DatabaseLoadContext {
  chat: ChatMessage[];
  isolationKey: string;
  template: TableDatabase | null;
  chatId: string;
}

export interface WorldbookSyncContext {
  chatId: string;
  isolationKey: string;
  database: TableDatabase | null;
  chat: readonly ChatMessage[];
  trigger: 'chat-rebuild' | 'update' | 'manual';
}

export interface OptimizationAutoRunContext {
  messageIndex: number;
  chatId: string;
  isolationKey: string;
  signal: AbortSignal;
}

export interface EventOrchestratorOptions {
  store: RuntimeStateStore;
  settings: SettingsService;
  chatGateway: Pick<ChatGateway, 'getChatMessages' | 'getChatId'>;
  getIsolationKey: () => string;
  eventBus?: HostEventBus;
  getActiveTemplate?: () => TableDatabase | null;
  loadDatabase?: (context: DatabaseLoadContext) => Promise<TableDatabase | null> | TableDatabase | null;
  sqlApplier?: SqlReplayApplier;
  syncWorldbook?: (context: WorldbookSyncContext) => Promise<unknown> | unknown;
  runOptimization?: (context: OptimizationAutoRunContext) => Promise<unknown> | unknown;
  scheduler?: AutoUpdateSchedulerPort;
  autoLoop?: AutoLoopGenerationPort | null;
  sendLease?: SendLeaseManager;
  readFlightMode?: (chat: readonly ChatMessage[], isolationKey: string) => FlightModeState | null;
  isFlightModeActive?: () => boolean;
  /** Live host API mode (`host.mainApi`); falls back to the tracked MAIN_API_CHANGED value. */
  getMainApi?: () => string | undefined;
  timers?: EventOrchestratorTimers;
  rebuildDelayMs?: number;
  newMessageDebounceMs?: number;
  mutationDebounceMs?: number;
}

const DEFAULT_REBUILD_DELAY_MS = 1200;
const DEFAULT_NEW_MESSAGE_DEBOUNCE_MS = 500;
const DEFAULT_MUTATION_DEBOUNCE_MS = 300;
const TEXT_COMPLETION_API = 'textgenerationwebui';
const BACKENDS_WITHOUT_NEGATIVE_PROMPT = new Set([
  'generic', 'vllm', 'featherless', 'infermaticai', 'togetherai', 'openrouter', 'ollama',
]);

const defaultTimers: EventOrchestratorTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? '').trim() || '未知错误';
}

function defaultLoadDatabase(
  context: DatabaseLoadContext,
  sqlApplier?: SqlReplayApplier,
): TableDatabase | null {
  if (!Array.isArray(context.chat) || context.chat.length === 0) return null;
  const result = replayFramesToFloorDetailed(
    context.chat,
    context.isolationKey,
    context.chat.length - 1,
    context.template,
    sqlApplier ? { sqlApplier } : {},
  );
  return result.data ?? null;
}

function resolveTargetAiIndex(chat: readonly ChatMessage[], messageIndex: number | null): number {
  if (
    typeof messageIndex === 'number'
    && Number.isInteger(messageIndex)
    && messageIndex >= 0
    && messageIndex < chat.length
    && !chat[messageIndex]?.is_user
  ) {
    return messageIndex;
  }
  return getLatestAiMessageIndex(chat);
}

export class EventOrchestrator {
  private readonly options: EventOrchestratorOptions;
  private readonly eventBus: HostEventBus;
  private readonly timers: EventOrchestratorTimers;
  private readonly rebuildDelayMs: number;
  private readonly newMessageDebounceMs: number;
  private readonly mutationDebounceMs: number;
  private readonly unsubscribers: Array<() => void> = [];
  private autoLoopUnsubscribe: (() => void) | null = null;
  private rebuildHandle: unknown = null;
  private newMessageHandle: unknown = null;
  private mutationHandle: unknown = null;
  private pendingMessageIndex: number | null = null;
  private optimizationController: AbortController | null = null;
  private started = false;
  private disposed = false;
  private trackedMainApi = '';

  constructor(options: EventOrchestratorOptions) {
    this.options = options;
    this.eventBus = options.eventBus ?? createHostEventBus();
    this.timers = options.timers ?? defaultTimers;
    this.rebuildDelayMs = Math.max(0, Number(options.rebuildDelayMs ?? DEFAULT_REBUILD_DELAY_MS) || 0);
    this.newMessageDebounceMs = Math.max(0, Number(options.newMessageDebounceMs ?? DEFAULT_NEW_MESSAGE_DEBOUNCE_MS) || 0);
    this.mutationDebounceMs = Math.max(0, Number(options.mutationDebounceMs ?? DEFAULT_MUTATION_DEBOUNCE_MS) || 0);
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    const bus = this.eventBus;
    this.unsubscribers.push(
      bus.on('CHAT_CHANGED', (chatFileName) => this.handleChatChanged(chatFileName)),
      bus.on('GENERATION_STARTED', (_type, _params, dryRun) => this.handleGenerationStarted(dryRun)),
      bus.on('GENERATION_STOPPED', () => this.handleGenerationStopped()),
      bus.on('GENERATION_ENDED', (messageId) => this.handleGenerationEnded(messageId), 'first'),
      bus.on('MESSAGE_RECEIVED', (messageId) => this.handleGenerationEnded(messageId)),
      bus.on('MESSAGE_DELETED', () => this.handleChatMutation('deleted')),
      bus.on('MESSAGE_SWIPED', () => this.handleChatMutation('swiped')),
      bus.on('MESSAGE_UPDATED', () => this.handleChatMutation('updated')),
      bus.on('MAIN_API_CHANGED', (payload) => this.handleMainApiChanged(payload), 'last'),
      bus.on('GENERATION_AFTER_COMMANDS', (type, _params, dryRun) => this.handleGenerationAfterCommands(type, dryRun), 'last'),
      bus.on('CHAT_COMPLETION_SETTINGS_READY', (payload) => this.expandChatCompletionPayload(payload), 'last'),
      bus.on('GENERATE_AFTER_DATA', (payload, dryRun) => this.expandTextCompletionPayload(payload, dryRun), 'last'),
      bus.on('MESSAGE_SENT', () => this.handleMessageSent(), 'last'),
      bus.on('WORLDINFO_ENTRIES_LOADED', () => this.handleWorldbookEntriesLoaded(), 'last'),
    );
    if (this.options.autoLoop?.subscribe) {
      this.autoLoopUnsubscribe = this.options.autoLoop.subscribe((event) => {
        this.options.store.setState({ autoLoopState: event.state });
      });
    }
  }

  /** Tracks `MAIN_API_CHANGED`; expands prompt templates for chat completions. */
  private handleMainApiChanged(payload?: { apiId?: string }): void {
    if (this.disposed) return;
    const apiId = typeof payload?.apiId === 'string' ? payload.apiId.trim() : '';
    if (apiId) this.trackedMainApi = apiId;
  }

  private resolveMainApi(): string {
    try {
      const live = this.options.getMainApi?.() ?? getSillyTavernContext()?.mainApi;
      if (typeof live === 'string' && live.trim()) return live.trim();
    } catch {
      // Host context unavailable; fall through to the tracked mode.
    }
    return this.trackedMainApi;
  }

  private handleGenerationAfterCommands(_type?: string, _dryRun?: boolean): void {
    if (this.disposed) return;
    if (!this.trackedMainApi) this.trackedMainApi = this.resolveMainApi();
  }

  private handleMessageSent(): void {
    if (this.disposed) return;
    this.pendingMessageIndex = null;
  }

  private handleWorldbookEntriesLoaded(): void {
    // Reserved for worldbook final-prompt filtering; keep the listener slot registered last.
    if (this.disposed) return;
  }

  private createTemplateProcessor() {
    const settings = this.options.settings.getSettings();
    const chat = this.options.chatGateway.getChatMessages();
    const context = createPromptTemplateContextFromChat(
      chat,
      this.options.store.getState().currentDb,
      settings.promptTemplateSettings?.maxNestingDepth ?? 10,
    );
    return createPromptTemplateProcessor(context);
  }

  private isPromptTemplateEnabled(): boolean {
    return this.options.settings.getSettings().promptTemplateSettings?.enabled !== false;
  }

  /** Chat completion (`openai`-style): expand template tags in `messages[].content`. */
  private expandChatCompletionPayload(payload?: Record<string, unknown>): void {
    if (this.disposed || !payload || !this.isPromptTemplateEnabled()) return;
    const messages = payload.messages;
    if (!Array.isArray(messages)) return;
    const process = this.createTemplateProcessor();
    for (const message of messages) {
      if (!message || typeof message !== 'object') continue;
      const record = message as { content?: unknown };
      if (typeof record.content === 'string') {
        record.content = process(record.content);
      } else if (Array.isArray(record.content)) {
        for (const part of record.content) {
          if (part && typeof part === 'object') {
            const textPart = part as { type?: unknown; text?: unknown };
            if (textPart.type === 'text' && typeof textPart.text === 'string') {
              textPart.text = process(textPart.text);
            }
          }
        }
      }
    }
  }

  /** Text completion (`textgenerationwebui`): expand template tags in the string prompt. */
  private expandTextCompletionPayload(payload?: Record<string, unknown>, dryRun?: boolean): void {
    if (this.disposed || !payload || dryRun === true || payload.type === 'quiet') return;
    if (this.resolveMainApi() !== TEXT_COMPLETION_API) return;
    if (typeof payload.prompt !== 'string' || !payload.prompt) return;
    if (!this.isPromptTemplateEnabled()) return;
    const process = this.createTemplateProcessor();
    const originalPrompt = payload.prompt;
    const expandedPrompt = process(originalPrompt);
    const negative = payload.negative_prompt;
    if (typeof negative === 'string') {
      const apiType = typeof payload.api_type === 'string' ? payload.api_type.trim() : '';
      if (!BACKENDS_WITHOUT_NEGATIVE_PROMPT.has(apiType)) {
        payload.negative_prompt = negative === originalPrompt ? expandedPrompt : process(negative);
      }
    }
    payload.prompt = expandedPrompt;
  }

  handleChatChanged(chatFileName?: string): void {
    if (this.disposed) return;
    this.clearRebuildTimer();
    this.clearNewMessageTimer();
    this.clearMutationTimer();
    this.pendingMessageIndex = null;
    this.abortOptimization('chat_changed');

    const epoch = this.options.store.bumpChatChangeEpoch();
    this.options.sendLease?.onChatChanged();
    this.options.scheduler?.onChatChanged();

    const chatId = this.resolveChatId(chatFileName);
    const isolationKey = this.options.getIsolationKey();
    this.options.store.setState({
      currentChatId: chatId,
      isolationKey,
      currentDb: null,
      activeTemplate: null,
      isUpdating: false,
      updateProgress: createInitialUpdateProgress(),
      flightMode: null,
      lastError: null,
    });
    this.options.store.emitUiEvent({ type: 'chat-changed', chatId });

    this.rebuildHandle = this.timers.setTimeout(() => {
      this.rebuildHandle = null;
      void this.runRebuild(epoch);
    }, this.rebuildDelayMs);
  }

  handleGenerationStarted(dryRun?: boolean): void {
    if (this.disposed || dryRun === true) return;
    this.options.store.setState({ lastError: null });
  }

  handleGenerationStopped(): void {
    if (this.disposed) return;
    this.clearNewMessageTimer();
    this.pendingMessageIndex = null;
    this.abortOptimization('generation_stopped');
    this.options.store.bumpStopEpoch();
    this.options.sendLease?.onGenerationStopped();
  }

  handleGenerationEnded(messageId?: number): void {
    if (this.disposed) return;
    this.scheduleNewMessage(typeof messageId === 'number' ? messageId : null);
  }

  handleChatMutation(kind: 'deleted' | 'swiped' | 'updated'): void {
    if (this.disposed) return;
    this.clearNewMessageTimer();
    this.pendingMessageIndex = null;
    this.abortOptimization('chat_mutated');
    if (kind === 'deleted' || kind === 'swiped') this.options.scheduler?.onChatChanged();

    this.clearMutationTimer();
    const epoch = this.options.store.getState().chatChangeEpoch;
    this.mutationHandle = this.timers.setTimeout(() => {
      this.mutationHandle = null;
      void this.runMutationRefresh(epoch);
    }, this.mutationDebounceMs);
  }

  /** Aborts the in-flight content optimization run (if any). */
  abortOptimization(reason = 'aborted'): void {
    const controller = this.optimizationController;
    if (!controller) return;
    this.optimizationController = null;
    try {
      controller.abort(new Error(reason));
    } catch {
      controller.abort();
    }
  }

  /** Immediately reloads the current chat's table state and publishes it to the store. */
  async refreshDatabase(): Promise<TableDatabase | null> {
    const chat = this.options.chatGateway.getChatMessages();
    const chatId = this.resolveChatId();
    const isolationKey = this.options.getIsolationKey();
    const template = this.options.getActiveTemplate?.() ?? null;
    let database: TableDatabase | null = null;
    try {
      database = (await this.loadDatabase({ chat, isolationKey, template, chatId })) ?? null;
    } catch (error) {
      this.options.store.setError(errorMessage(error), error);
    }
    const flightMode = this.options.readFlightMode?.(chat, isolationKey) ?? null;
    this.options.store.setState({
      currentChatId: chatId,
      isolationKey,
      currentDb: database,
      activeTemplate: template,
      flightMode,
    });
    return database;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.clearRebuildTimer();
    this.clearNewMessageTimer();
    this.clearMutationTimer();
    this.pendingMessageIndex = null;
    this.abortOptimization('disposed');
    if (this.autoLoopUnsubscribe) {
      try {
        this.autoLoopUnsubscribe();
      } catch {
        // Ignore listener cleanup errors.
      }
      this.autoLoopUnsubscribe = null;
    }
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      try {
        unsubscribe();
      } catch {
        // Ignore host detach errors.
      }
    }
  }

  private resolveChatId(chatFileName?: string): string {
    let live = '';
    try {
      live = String(this.options.chatGateway.getChatId() ?? '').trim();
    } catch {
      live = '';
    }
    if (live) return live;
    const fallback = String(chatFileName ?? '').trim();
    if (fallback) return fallback;
    return this.options.store.getState().currentChatId;
  }

  private loadDatabase(context: DatabaseLoadContext): Promise<TableDatabase | null> | TableDatabase | null {
    if (this.options.loadDatabase) return this.options.loadDatabase(context);
    return defaultLoadDatabase(context, this.options.sqlApplier);
  }

  private async runRebuild(epoch: number): Promise<void> {
    if (this.disposed || epoch !== this.options.store.getState().chatChangeEpoch) return;
    const chat = this.options.chatGateway.getChatMessages();
    const chatId = this.resolveChatId();
    const isolationKey = this.options.getIsolationKey();
    const template = this.options.getActiveTemplate?.() ?? null;
    let database: TableDatabase | null = null;
    try {
      database = (await this.loadDatabase({ chat, isolationKey, template, chatId })) ?? null;
    } catch (error) {
      this.options.store.setError(errorMessage(error), error);
    }
    if (this.disposed || epoch !== this.options.store.getState().chatChangeEpoch) return;

    if (this.options.syncWorldbook) {
      try {
        await this.options.syncWorldbook({ chatId, isolationKey, database, chat, trigger: 'chat-rebuild' });
      } catch (error) {
        logWarn('[RuntimeEvents] 聊天重建后世界书同步失败:', error);
      }
    }
    if (this.disposed || epoch !== this.options.store.getState().chatChangeEpoch) return;

    const flightMode = this.options.readFlightMode?.(chat, isolationKey) ?? null;
    this.options.store.setState({
      currentChatId: chatId,
      isolationKey,
      currentDb: database,
      activeTemplate: template,
      flightMode,
    });
    this.options.store.emitUiEvent({ type: 'chat-rebuild-settled', chatId });
  }

  private scheduleNewMessage(messageIndex: number | null): void {
    this.clearNewMessageTimer();
    this.pendingMessageIndex = messageIndex;
    const epoch = this.options.store.getState().chatChangeEpoch;
    const stopEpoch = this.options.store.getState().stopEpoch;
    this.newMessageHandle = this.timers.setTimeout(() => {
      this.newMessageHandle = null;
      const pendingIndex = this.pendingMessageIndex;
      this.pendingMessageIndex = null;
      void this.runNewMessagePipeline(epoch, stopEpoch, pendingIndex);
    }, this.newMessageDebounceMs);
  }

  private async runNewMessagePipeline(
    epoch: number,
    stopEpoch: number,
    messageIndex: number | null,
  ): Promise<void> {
    if (this.disposed) return;
    if (epoch !== this.options.store.getState().chatChangeEpoch) return;
    if (stopEpoch !== this.options.store.getState().stopEpoch) return;

    const chat = this.options.chatGateway.getChatMessages();
    const chatId = this.resolveChatId();
    const isolationKey = this.options.getIsolationKey();
    const template = this.options.getActiveTemplate?.() ?? null;
    let database: TableDatabase | null = null;
    try {
      database = (await this.loadDatabase({ chat, isolationKey, template, chatId })) ?? null;
    } catch (error) {
      this.options.store.setError(errorMessage(error), error);
    }
    if (this.isPipelineStale(epoch, stopEpoch)) return;

    const flightMode = this.options.readFlightMode?.(chat, isolationKey) ?? null;
    this.options.store.setState({
      currentChatId: chatId,
      isolationKey,
      currentDb: database,
      activeTemplate: template,
      flightMode,
    });

    const targetIndex = resolveTargetAiIndex(chat, messageIndex);
    if (targetIndex >= 0 && this.options.runOptimization) {
      const controller = new AbortController();
      this.optimizationController = controller;
      try {
        await this.options.runOptimization({ messageIndex: targetIndex, chatId, isolationKey, signal: controller.signal });
      } catch (error) {
        if (!controller.signal.aborted) this.options.store.setError(errorMessage(error), error);
      } finally {
        if (this.optimizationController === controller) this.optimizationController = null;
      }
    }
    if (this.isPipelineStale(epoch, stopEpoch)) return;

    const flightActive = this.options.isFlightModeActive?.() === true
      || this.options.readFlightMode?.(chat, isolationKey)?.enabled === true;
    if (this.options.autoLoop && !flightActive) {
      try {
        await this.options.autoLoop.handleGenerationEnd({
          chatIdentity: `${chatId}::${isolationKey}`,
          content: targetIndex >= 0 ? String(chat[targetIndex]?.mes ?? '') : undefined,
          loopTags: this.options.settings.getSettings().plotSettings?.loopSettings?.loopTags ?? '',
        });
      } catch (error) {
        logWarn('[RuntimeEvents] 自动循环续写处理失败:', error);
      }
    }
    if (this.isPipelineStale(epoch, stopEpoch)) return;

    if (!flightActive && this.options.scheduler) {
      try {
        await this.options.scheduler.triggerNow('generation_ended');
      } catch (error) {
        this.options.store.setError(errorMessage(error), error);
      }
    }
  }

  private async runMutationRefresh(epoch: number): Promise<void> {
    if (this.disposed || epoch !== this.options.store.getState().chatChangeEpoch) return;
    const chat = this.options.chatGateway.getChatMessages();
    const chatId = this.resolveChatId();
    const isolationKey = this.options.getIsolationKey();
    const template = this.options.getActiveTemplate?.() ?? null;
    let database: TableDatabase | null = null;
    try {
      database = (await this.loadDatabase({ chat, isolationKey, template, chatId })) ?? null;
    } catch (error) {
      this.options.store.setError(errorMessage(error), error);
    }
    if (this.disposed || epoch !== this.options.store.getState().chatChangeEpoch) return;

    const flightMode = this.options.readFlightMode?.(chat, isolationKey) ?? null;
    this.options.store.setState({
      currentChatId: chatId,
      isolationKey,
      currentDb: database,
      activeTemplate: template,
      flightMode,
    });
    this.options.store.emitUiEvent({ type: 'chat-mutated', chatId });
  }

  private isPipelineStale(epoch: number, stopEpoch: number): boolean {
    if (this.disposed) return true;
    const state = this.options.store.getState();
    return epoch !== state.chatChangeEpoch || stopEpoch !== state.stopEpoch;
  }

  private clearRebuildTimer(): void {
    if (this.rebuildHandle === null) return;
    const handle = this.rebuildHandle;
    this.rebuildHandle = null;
    this.timers.clearTimeout(handle);
  }

  private clearNewMessageTimer(): void {
    if (this.newMessageHandle === null) return;
    const handle = this.newMessageHandle;
    this.newMessageHandle = null;
    this.timers.clearTimeout(handle);
  }

  private clearMutationTimer(): void {
    if (this.mutationHandle === null) return;
    const handle = this.mutationHandle;
    this.mutationHandle = null;
    this.timers.clearTimeout(handle);
  }
}
