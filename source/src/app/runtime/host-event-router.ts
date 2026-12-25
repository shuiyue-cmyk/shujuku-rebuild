/**
 * app/runtime/host-event-router.ts — Instance-scoped host event router coordinating
 * lifecycle events across Table, Recall, Plot, Vector, Optimization, and Continuation domains.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 */

import { isAiFloor } from '../../core/ai-floor';
import { CoalescedScheduler, type EpochGuard, type TimerAdapter } from '../../core/concurrency';
import {
  NOOP_LOGGER,
  SYSTEM_CLOCK,
  type ChatMessageRecord,
  type Clock,
  type EpochToken,
  type IHostGateway,
  type Logger,
} from '../../core/contracts';
import type { ISettingsDomain, ITableDomain } from '../../domain/contracts';
import type { IPlotDomain, IRecallDomain, IWorldbookDomain } from '../../domain/m4-contracts';
import type {
  IContinuationDomain,
  IOptimizationDomain,
  IVectorDomain,
} from '../../domain/m5-contracts';
import { evaluateAutoFillEligibility } from '../../domain/table/fill-planner';
import { parseSkillMeta } from '../../domain/worldbook/comment-meta';
import type { WorldbookReadConfig } from '../../domain/m4-contracts';
import {
  HOST_EVENT_NAMES,
  type HostEventKey,
  type IHostEventRouter,
  type IPerformanceTracer,
} from '../contracts';

export const DEFAULT_MATERIALIZATION_RETRIES = 3;
export const DEFAULT_MATERIALIZATION_RETRY_DELAY_MS = 100;
export const DEFAULT_MUTATION_DEBOUNCE_MS = 150;
const RECENT_CONTEXT_FLOOR_LIMIT = 10;

export interface TurnPromptInjector {
  setTurnPromptInjection(text: string | null): void;
  setTurnBlockedWorldbookKeys(keys: ReadonlySet<string>): void;
  clearTurnInjections(): void;
}

export interface HostEventRouterOptions {
  readonly host: IHostGateway;
  readonly table: ITableDomain;
  readonly settings: ISettingsDomain;
  readonly worldbook: IWorldbookDomain;
  readonly recall: IRecallDomain;
  readonly plot: IPlotDomain;
  readonly vector: IVectorDomain;
  readonly optimization: IOptimizationDomain;
  readonly continuation: IContinuationDomain;
  readonly epochGuard: EpochGuard;
  readonly tracer: IPerformanceTracer;
  readonly completionCompat?: TurnPromptInjector;
  readonly onFillRunEnded?: () => void;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly materializationRetries?: number;
  readonly materializationRetryDelayMs?: number;
  readonly mutationDebounceMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timer?: TimerAdapter;
  readonly eventTypes?: Readonly<Partial<Record<HostEventKey, string>>>;
  readonly getWindow?: () => Record<string, unknown> | null;
}

interface FillBatchRunner {
  runFillBatch(request?: {
    mode?: 'auto' | 'manual' | 'group' | 'catch_up';
    targetSheetKeys?: readonly string[];
    messageIndex?: number;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; epoch: EpochToken; groupsProcessed: number }>;
}

function hasRunFillBatch(table: ITableDomain): table is ITableDomain & FillBatchRunner {
  return typeof (table as Partial<FillBatchRunner>).runFillBatch === 'function';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>(resolve => {
    globalThis.setTimeout(resolve, ms);
  });
}

function isQuietOrIgnoredGeneration(genType: string | null): boolean {
  if (!genType) return false;
  const normalized = genType.trim().toLowerCase();
  return normalized === 'quiet' || normalized === 'impersonate';
}

function isDryRunFlag(type?: unknown, options?: unknown, dryRun?: unknown): boolean {
  if (dryRun === true) return true;
  if (isRecord(type) && type['dryRun'] === true) return true;
  if (isRecord(options) && options['dryRun'] === true) return true;
  return false;
}

function buildWorldbookReadConfigFromSections(sections: Readonly<Record<string, unknown>>): WorldbookReadConfig {
  const raw = sections['plotWorldbookConfig']
    ?? sections['worldbookConfig']
    ?? sections['worldbook']
    ?? sections['worldbookSettings'];
  const rec = isRecord(raw) ? raw : {};
  const sourceRaw = typeof rec['source'] === 'string' ? rec['source'] : 'character';
  const sourceMode: WorldbookReadConfig['sourceMode'] =
    sourceRaw === 'manual' ? 'manual' : (sourceRaw === 'chat' ? 'chat' : 'character');
  const manualBookNames = Array.isArray(rec['manualSelection'])
    ? rec['manualSelection'].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  return {
    sourceMode,
    manualBookNames,
    includeConstantEntries: rec['includeConstantEntries'] !== false,
    includeKeywordEntries: rec['includeKeywordEntries'] !== false,
    excludeDatabaseGenerated: rec['excludeDatabaseGenerated'] !== false,
  };
}

function extractChatIdArg(args: readonly unknown[]): string | undefined {
  const first = args[0];
  if (typeof first === 'string' && first.trim().length > 0) {
    return first.trim();
  }
  if (isRecord(first)) {
    const candidate = first['chatId'] ?? first['chat_id'] ?? first['id'];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
}

function extractMessageIndexArg(arg: unknown): number | undefined {
  if (typeof arg === 'number' && Number.isInteger(arg) && arg >= 0) {
    return arg;
  }
  return undefined;
}

function extractGenerationType(primary: unknown, options?: unknown): string | null {
  // TT 2.3+ Agent resume events (`{ agentResume: true }`) are valid non-quiet AI generations.
  if (
    (isRecord(primary) && primary['agentResume'] === true)
    || (isRecord(options) && options['agentResume'] === true)
  ) {
    return 'agent_resume';
  }
  if (typeof primary === 'string' && primary.trim().length > 0) {
    return primary.trim().toLowerCase();
  }
  if (isRecord(primary)) {
    if (primary['quiet'] === true || primary['isQuiet'] === true || primary['is_quiet'] === true) {
      return 'quiet';
    }
    const typeVal = primary['type'] ?? primary['generationType'] ?? primary['mode'];
    if (typeof typeVal === 'string' && typeVal.trim().length > 0) {
      return typeVal.trim().toLowerCase();
    }
  }
  if (isRecord(options)) {
    if (options['quiet'] === true || options['isQuiet'] === true || options['is_quiet'] === true) {
      return 'quiet';
    }
    const typeVal = options['type'] ?? options['generationType'] ?? options['mode'];
    if (typeof typeVal === 'string' && typeVal.trim().length > 0) {
      return typeVal.trim().toLowerCase();
    }
  }
  return null;
}

function readEventTypesFromRecord(source: unknown): Record<string, unknown> | null {
  if (!isRecord(source)) return null;
  const direct = source['eventTypes'];
  if (isRecord(direct)) return direct;
  const snake = source['event_types'];
  if (isRecord(snake)) return snake;
  return null;
}

function readDynamicEventTypes(
  host: IHostGateway,
  getWindow?: () => Record<string, unknown> | null,
): Record<string, unknown> | null {
  const hostObj = host as unknown;
  if (isRecord(hostObj)) {
    const getter = hostObj['getEventTypes'];
    if (typeof getter === 'function') {
      try {
        const result: unknown = (getter as () => unknown).call(hostObj);
        if (isRecord(result)) return result;
      } catch {
        // Ignore host getter failures and fall back.
      }
    }
    const fromHost = readEventTypesFromRecord(hostObj);
    if (fromHost) return fromHost;
  }

  const win = getWindow ? getWindow() : null;
  if (!win) return null;

  const st = isRecord(win['SillyTavern']) ? win['SillyTavern'] : null;
  const stGetContext = st && typeof st['getContext'] === 'function' ? st['getContext'] : null;
  if (stGetContext) {
    try {
      const ctx: unknown = (stGetContext as () => unknown).call(st);
      const fromCtx = readEventTypesFromRecord(ctx);
      if (fromCtx) return fromCtx;
    } catch {
      // Ignore context lookup failures.
    }
  }

  const globalGetContext = typeof win['getContext'] === 'function' ? win['getContext'] : null;
  if (globalGetContext) {
    try {
      const ctx: unknown = (globalGetContext as () => unknown).call(win);
      const fromCtx = readEventTypesFromRecord(ctx);
      if (fromCtx) return fromCtx;
    } catch {
      // Ignore context lookup failures.
    }
  }

  return readEventTypesFromRecord(win);
}

function buildEchoFingerprint(floorIndex: number, text: string): string {
  return `${floorIndex}:${text.length}:${text.slice(0, 120)}`;
}

function collectRecentMessages(
  chat: readonly ChatMessageRecord[],
  limit: number = RECENT_CONTEXT_FLOOR_LIMIT,
): string[] {
  const start = Math.max(0, chat.length - limit);
  const out: string[] = [];
  for (let i = start; i < chat.length; i += 1) {
    const msg = chat[i];
    if (msg && typeof msg.mes === 'string' && msg.mes.trim().length > 0) {
      out.push(msg.mes);
    }
  }
  return out;
}

function computeRecentMessageChars(
  chat: readonly ChatMessageRecord[],
  limit: number = RECENT_CONTEXT_FLOOR_LIMIT,
): number {
  const start = Math.max(0, chat.length - limit);
  let total = 0;
  for (let i = start; i < chat.length; i += 1) {
    const msg = chat[i];
    if (msg && typeof msg.mes === 'string') {
      total += msg.mes.length;
    }
  }
  return total;
}

function extractUserInput(chat: readonly ChatMessageRecord[], messageIndex?: number): string {
  if (messageIndex !== undefined && messageIndex >= 0 && messageIndex < chat.length) {
    const target = chat[messageIndex];
    if (target && typeof target.mes === 'string') {
      return target.mes;
    }
  }
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    const msg = chat[i];
    if (msg && msg.is_user === true && typeof msg.mes === 'string') {
      return msg.mes;
    }
  }
  const latest = chat.length > 0 ? chat[chat.length - 1] : undefined;
  return latest && typeof latest.mes === 'string' ? latest.mes : '';
}

function isMaterializedAiMessage(msg: ChatMessageRecord | undefined): msg is ChatMessageRecord & { mes: string } {
  if (!isAiFloor(msg)) return false;
  return typeof msg.mes === 'string' && msg.mes.trim().length > 0;
}

/**
 * Coordinates host events across all vnext domains with epoch guards,
 * coalesced mutation rollbacks, bounded floor materialization waiting,
 * and structured performance spans.
 */
export class HostEventRouter implements IHostEventRouter {
  private readonly host: IHostGateway;
  private readonly table: ITableDomain;
  private readonly settings: ISettingsDomain;
  private readonly worldbook: IWorldbookDomain;
  private readonly recall: IRecallDomain;
  private readonly plot: IPlotDomain;
  private readonly vector: IVectorDomain;
  private readonly optimization: IOptimizationDomain;
  private readonly continuation: IContinuationDomain;
  private readonly epochGuard: EpochGuard;
  private readonly tracer: IPerformanceTracer;
  private readonly completionCompat: TurnPromptInjector | undefined;
  private readonly onFillRunEnded: (() => void) | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly materializationRetries: number;
  private readonly materializationRetryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly explicitEventTypes: Readonly<Partial<Record<HostEventKey, string>>> | undefined;
  private readonly getWindow: (() => Record<string, unknown> | null) | undefined;

  private readonly mutationScheduler: CoalescedScheduler;
  private unsubscribers: Array<() => void> = [];
  private activeFillAbort: AbortController | null = null;
  private running = false;
  private disposed = false;

  // Instance-scoped generation-gate flags (zero global mutable state).
  private isGenerating = false;
  private wasStoppedByUser = false;
  private lastGenerationDryRun = false;
  private preGenExecutedForTurn = false;
  private lastUserSendAt = 0;
  private lastAutoFillEchoFingerprint: string | null = null;
  private lastFilledFloorIndex = -1;
  private lastGenerationType: string | null = null;
  private pendingMutationReason: 'deleted' | 'swiped' | 'edited' | null = null;

  constructor(options: HostEventRouterOptions) {
    this.host = options.host;
    this.table = options.table;
    this.settings = options.settings;
    this.worldbook = options.worldbook;
    this.recall = options.recall;
    this.plot = options.plot;
    this.vector = options.vector;
    this.optimization = options.optimization;
    this.continuation = options.continuation;
    this.epochGuard = options.epochGuard;
    this.tracer = options.tracer;
    this.completionCompat = options.completionCompat;
    this.onFillRunEnded = options.onFillRunEnded;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.materializationRetries = Math.max(
      0,
      Math.floor(options.materializationRetries ?? DEFAULT_MATERIALIZATION_RETRIES),
    );
    this.materializationRetryDelayMs = Math.max(
      0,
      Math.floor(options.materializationRetryDelayMs ?? DEFAULT_MATERIALIZATION_RETRY_DELAY_MS),
    );
    this.sleep = options.sleep ?? defaultSleep;
    this.explicitEventTypes = options.eventTypes;
    this.getWindow = options.getWindow;

    const mutationDebounceMs = Math.max(
      0,
      Math.floor(options.mutationDebounceMs ?? DEFAULT_MUTATION_DEBOUNCE_MS),
    );
    this.mutationScheduler = new CoalescedScheduler(
      () => {
        const reason = this.pendingMutationReason ?? 'edited';
        this.pendingMutationReason = null;
        return this.handleChatMutated(reason);
      },
      {
        delayMs: mutationDebounceMs,
        clock: this.clock,
        timer: options.timer,
      },
    );
  }

  getGenerationState(): Readonly<{
    isGenerating: boolean;
    wasStoppedByUser: boolean;
    lastUserSendAt: number;
    lastFilledFloorIndex: number;
    lastGenerationType: string | null;
    lastAutoFillEchoFingerprint: string | null;
  }> {
    return {
      isGenerating: this.isGenerating,
      wasStoppedByUser: this.wasStoppedByUser,
      lastUserSendAt: this.lastUserSendAt,
      lastFilledFloorIndex: this.lastFilledFloorIndex,
      lastGenerationType: this.lastGenerationType,
      lastAutoFillEchoFingerprint: this.lastAutoFillEchoFingerprint,
    };
  }

  start(): void {
    if (this.disposed || this.running) return;
    this.running = true;

    const dynamicTypes = readDynamicEventTypes(this.host, this.getWindow);
    const resolveName = (key: HostEventKey): string => {
      const explicit = this.explicitEventTypes?.[key];
      if (typeof explicit === 'string' && explicit.length > 0) return explicit;
      const dynamic = dynamicTypes ? dynamicTypes[key] : undefined;
      if (typeof dynamic === 'string' && dynamic.length > 0) return dynamic;
      return HOST_EVENT_NAMES[key];
    };

    const subscribe = (
      key: HostEventKey,
      listener: (...args: unknown[]) => void,
      options?: { priority?: 'normal' | 'first' | 'last' },
    ): void => {
      const unsub = this.host.onHostEvent(resolveName(key), listener, options);
      this.unsubscribers.push(unsub);
    };

    subscribe('CHAT_CHANGED', (...args) => {
      void this.handleChatChanged(extractChatIdArg(args));
    });
    subscribe('CHAT_DELETED', (...args) => {
      void this.handleChatDeleted(extractChatIdArg(args));
    });
    subscribe('GROUP_CHAT_DELETED', (...args) => {
      void this.handleChatDeleted(extractChatIdArg(args));
    });
    subscribe('GENERATION_STARTED', (type, options, dryRun) => {
      this.handleGenerationStarted(type, options, dryRun);
    });
    subscribe('GENERATION_AFTER_COMMANDS', (type, options, dryRun) => {
      void this.handleGenerationAfterCommands(type, options, dryRun);
    }, { priority: 'first' });
    subscribe('GENERATION_STOPPED', () => {
      this.handleGenerationStopped();
    });
    subscribe('MESSAGE_SENT', (index) => {
      void this.handleMessageSent(extractMessageIndexArg(index));
    });
    subscribe('GENERATION_ENDED', (data) => {
      void this.handleGenerationEnded(data);
    });
    subscribe('MESSAGE_DELETED', () => {
      this.scheduleChatMutation('deleted');
    });
    subscribe('MESSAGE_SWIPED', () => {
      this.scheduleChatMutation('swiped');
    });
    subscribe('MESSAGE_EDITED', () => {
      this.scheduleChatMutation('edited');
    });
  }

  stop(): void {
    if (!this.running && this.unsubscribers.length === 0) return;
    this.running = false;
    this.mutationScheduler.cancel();
    this.pendingMutationReason = null;
    this.abortActiveFill();

    const cleanups = this.unsubscribers;
    this.unsubscribers = [];
    for (const unsub of cleanups) {
      try {
        unsub();
      } catch (error: unknown) {
        this.logger.warn(`[HostEventRouter] Failed to unsubscribe host listener: ${errorMessage(error)}`);
      }
    }
  }

  isRunning(): boolean {
    return this.running && !this.disposed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.disposed = true;
  }

  async handleChatChanged(chatId?: string): Promise<void> {
    if (this.disposed) return;
    const span = this.tracer.startSpan('event.chat_changed', {
      chatId: chatId ?? this.host.getChatId(),
    });
    const extraMeta: Record<string, unknown> = {};

    try {
      this.plot.abortActiveRun();
      this.optimization.stopAutoCompression();
      this.abortActiveFill();

      const nextEpoch = this.epochGuard.advance();
      extraMeta['epoch'] = nextEpoch;

      this.mutationScheduler.cancel();
      this.pendingMutationReason = null;

      this.isGenerating = false;
      this.wasStoppedByUser = false;
      this.lastGenerationDryRun = false;
      this.preGenExecutedForTurn = false;
      this.lastGenerationType = null;
      this.lastAutoFillEchoFingerprint = null;
      this.lastFilledFloorIndex = -1;

      this.completionCompat?.clearTurnInjections();
      this.host.setExtensionPrompt?.('udb_recall', '');
      this.host.setExtensionPrompt?.('udb_plot', '');

      for (const session of this.continuation.listSessions()) {
        if (session.status === 'running') {
          this.continuation.pause(session.sessionId);
        }
      }

      const loadSpan = this.tracer.startSpan(
        'table.load_chat_session',
        { reason: 'chat_changed', chatId: chatId ?? this.host.getChatId() },
        span.runId,
      );
      try {
        const sessionState = await this.table.loadChatSession();
        loadSpan.end({ ok: true, ready: sessionState.ready, origin: sessionState.origin });
        extraMeta['ready'] = sessionState.ready;
        extraMeta['origin'] = sessionState.origin;
      } catch (error: unknown) {
        loadSpan.end({ ok: false, error: errorMessage(error) });
        throw error;
      }
    } catch (error: unknown) {
      extraMeta['error'] = errorMessage(error);
      this.logger.error(`[HostEventRouter] handleChatChanged failed: ${errorMessage(error)}`);
    } finally {
      span.end(extraMeta);
    }
  }

  async handleGenerationAfterCommands(type?: unknown, options?: unknown, dryRun?: unknown): Promise<void> {
    if (this.disposed) return;
    if (isDryRunFlag(type, options, dryRun)) return;
    const genType = extractGenerationType(type, options);
    if (genType === 'quiet' || genType === 'impersonate' || genType === 'agent_resume') {
      return;
    }

    const span = this.tracer.startSpan('event.generation_after_commands', { genType });
    const extraMeta: Record<string, unknown> = {};
    try {
      await this.handleBeforeGeneration({ extraMeta });
    } catch (error: unknown) {
      extraMeta['error'] = errorMessage(error);
      this.logger.error(`[HostEventRouter] handleGenerationAfterCommands failed: ${errorMessage(error)}`);
    } finally {
      span.end(extraMeta);
    }
  }

  async handleMessageSent(messageIndex?: number): Promise<void> {
    if (this.disposed) return;
    const span = this.tracer.startSpan('event.message_sent', { messageIndex });
    const extraMeta: Record<string, unknown> = {};

    try {
      this.lastUserSendAt = this.clock.now();
      await this.handleBeforeGeneration({ messageIndex, extraMeta });
    } catch (error: unknown) {
      extraMeta['error'] = errorMessage(error);
      this.logger.error(`[HostEventRouter] handleMessageSent failed: ${errorMessage(error)}`);
    } finally {
      span.end(extraMeta);
    }
  }

  private async handleBeforeGeneration(params: {
    messageIndex?: number;
    extraMeta: Record<string, unknown>;
  }): Promise<void> {
    if (this.preGenExecutedForTurn) {
      params.extraMeta['mode'] = 'deduped';
      return;
    }
    this.preGenExecutedForTurn = true;

    const chat = this.host.getChat();
    const userInput = extractUserInput(chat, params.messageIndex);
    const recentMessages = collectRecentMessages(chat);
    const catalog = this.table.getCatalog();
    const snapshot = this.settings.getSnapshot();
    const sections = this.settings.getActiveProfile().sections;
    const injectionParts: string[] = [];

    const standaloneActive = this.recall.isStandaloneActive();
    if (standaloneActive) {
      params.extraMeta['mode'] = 'standalone_recall';
      const recallResult = await this.recall.runRecall({
        userInput,
        recentMessages,
        catalog,
      });
      params.extraMeta['recallStatus'] = recallResult.status;
      if (recallResult.formattedBlock.trim().length > 0) {
        this.host.setExtensionPrompt?.('udb_recall', recallResult.formattedBlock, 1, 4);
        this.host.setExtensionPrompt?.('udb_plot', '', 1, 4);
        injectionParts.push(recallResult.formattedBlock);
      } else {
        this.host.setExtensionPrompt?.('udb_recall', '');
      }
    } else {
      const plotSection = isRecord(sections['plotSettings']) ? sections['plotSettings'] : null;
      const plotEnabled =
        snapshot.globalMeta.plotEnabledGlobal === true
        && (plotSection === null || plotSection['enabled'] !== false);

      if (plotEnabled) {
        params.extraMeta['mode'] = 'plot_progression';
        const wbConfig = buildWorldbookReadConfigFromSections(sections);
        const wbMatchText = [userInput, ...recentMessages].join('\n');
        const wbContext = await this.worldbook.collectWorldbookContext(wbConfig, wbMatchText);
        const plotResult = await this.plot.runPlotProgression({
          userInput,
          recentMessages,
          worldbookText: wbContext.formattedText,
          catalog,
        });
        params.extraMeta['plotStatus'] = plotResult.status;
        if (plotResult.finalInjectionText.trim().length > 0) {
          this.host.setExtensionPrompt?.('udb_plot', plotResult.finalInjectionText, 1, 4);
          this.host.setExtensionPrompt?.('udb_recall', '', 1, 4);
          injectionParts.push(plotResult.finalInjectionText);
        } else {
          this.host.setExtensionPrompt?.('udb_plot', '');
        }
      } else {
        params.extraMeta['mode'] = 'noop';
      }

      if (
        snapshot.globalMeta.summaryVectorIndexModeGlobal
        && !this.recall.shouldPauseVectorAutoRecall()
      ) {
        const chatId = this.host.getChatId();
        if (chatId) {
          const isolationKey = this.settings.getActiveIsolationCode();
          const vecResult = await this.vector.search({
            chatId,
            isolationKey,
            query: userInput,
          });
          params.extraMeta['vectorHitCount'] = vecResult.hits.length;
          if (vecResult.ok && vecResult.hits.length > 0) {
            const vectorBlock = [
              '<vector_memory>',
              ...vecResult.hits.map(hit => hit.text),
              '</vector_memory>',
            ].join('\n');
            injectionParts.push(vectorBlock);
          }
        }
      }
    }

    if (this.worldbook.getAgentControlMode() === 'agent') {
      const binding = await this.host.getCharacterWorldbookBinding();
      const bookNames: string[] = [];
      if (binding.primary && binding.primary.trim()) bookNames.push(binding.primary.trim());
      for (const extra of binding.additional) {
        const trimmed = extra.trim();
        if (trimmed && !bookNames.includes(trimmed)) bookNames.push(trimmed);
      }
      if (bookNames.length > 0) {
        const decision = await this.worldbook.evaluateAgentDecision({
          userInput,
          recentContext: recentMessages.join('\n'),
          bookNames,
        });
        params.extraMeta['agentDecisionOk'] = decision.ok;
        if (decision.ok) {
          const selectedKeys = new Set<string>(
            decision.selectedEntries.map(item => `${item.bookName}\u0000${String(item.entry.uid).trim()}`),
          );
          const blockedKeys = new Set<string>();
          for (const bookName of bookNames) {
            const entries = await this.host.getWorldbookEntries(bookName);
            for (const entry of entries) {
              if (!parseSkillMeta(entry.comment)) continue;
              const key = `${bookName}\u0000${String(entry.uid).trim()}`;
              if (!selectedKeys.has(key)) {
                blockedKeys.add(key);
              }
            }
          }
          this.completionCompat?.setTurnBlockedWorldbookKeys(blockedKeys);
        }
      }
    }

    if (injectionParts.length > 0) {
      this.completionCompat?.setTurnPromptInjection(injectionParts.join('\n\n'));
    }
  }

  async handleGenerationEnded(generationData?: unknown): Promise<void> {
    if (this.disposed) return;
    const span = this.tracer.startSpan('event.generation_ended');
    const extraMeta: Record<string, unknown> = {};

    const resolvedGenType = extractGenerationType(generationData) ?? this.lastGenerationType;
    this.isGenerating = false;
    this.lastGenerationType = null;
    this.preGenExecutedForTurn = false;
    this.completionCompat?.clearTurnInjections();

    try {
      if (this.lastGenerationDryRun) {
        this.lastGenerationDryRun = false;
        extraMeta['skipped'] = 'dry_run';
        return;
      }

      if (this.wasStoppedByUser) {
        this.wasStoppedByUser = false;
        extraMeta['skipped'] = 'stopped_by_user';
        return;
      }

      if (isQuietOrIgnoredGeneration(resolvedGenType)) {
        extraMeta['skipped'] = 'quiet_generation';
        extraMeta['generationType'] = resolvedGenType;
        return;
      }

      const capturedEpoch = this.epochGuard.current();
      extraMeta['epoch'] = capturedEpoch;

      const materialized = await this.waitForLatestAiFloor(capturedEpoch);
      if (!materialized) {
        extraMeta['skipped'] = this.disposed || !this.epochGuard.isCurrent(capturedEpoch)
          ? 'epoch_stale_or_disposed'
          : 'floor_not_materialized';
        return;
      }

      const { chat, floorIndex, message } = materialized;
      extraMeta['floorIndex'] = floorIndex;

      if (!this.table.getSessionState().ready) {
        extraMeta['skipped'] = 'table_not_ready';
        return;
      }

      const catalog = this.table.getCatalog();
      if (!catalog) {
        extraMeta['skipped'] = 'catalog_missing';
        return;
      }

      const profile = this.settings.getActiveProfile();
      const recentEchoFingerprint = buildEchoFingerprint(floorIndex, message.mes);
      const recentMessageChars = computeRecentMessageChars(chat);

      const decision = evaluateAutoFillEligibility({
        enabled: true,
        latestMessage: message,
        latestFloorIndex: floorIndex,
        lastFilledFloorIndex: this.lastFilledFloorIndex,
        recentMessageChars,
        settings: profile.autoFill,
        catalog,
        recentEchoFingerprint,
        lastEchoFingerprint: this.lastAutoFillEchoFingerprint,
      });

      if (!decision.shouldFill) {
        extraMeta['skipped'] = decision.reason;
        return;
      }

      const controller = new AbortController();
      this.abortActiveFill();
      this.activeFillAbort = controller;

      try {
        if (!hasRunFillBatch(this.table)) {
          extraMeta['skipped'] = 'run_fill_batch_unavailable';
          return;
        }

        const fillSpan = this.tracer.startSpan(
          'table.auto_fill',
          { floorIndex, targetSheets: decision.eligibleSheetKeys },
          span.runId,
        );
        let fillOk = false;
        try {
          const fillResult = await this.table.runFillBatch({
            mode: 'auto',
            targetSheetKeys: decision.eligibleSheetKeys,
            messageIndex: floorIndex,
            signal: controller.signal,
          });
          fillOk = fillResult.ok;
          fillSpan.end({ ok: fillResult.ok, groupsProcessed: fillResult.groupsProcessed });
        } catch (error: unknown) {
          fillSpan.end({ ok: false, error: errorMessage(error) });
          throw error;
        }

        if (this.disposed || !this.epochGuard.isCurrent(capturedEpoch)) {
          extraMeta['abortedReason'] = 'stale_epoch_after_fill';
          return;
        }

        if (fillOk) {
          this.lastFilledFloorIndex = floorIndex;
          this.lastAutoFillEchoFingerprint = recentEchoFingerprint;
        }
        extraMeta['fillOk'] = fillOk;
        this.onFillRunEnded?.();

        const updatedCatalog = this.table.getCatalog();
        const isolationKey = this.settings.getActiveIsolationCode();
        const chatId = this.host.getChatId();

        if (updatedCatalog) {
          const targetBook = await this.resolveWorldbookAutoSyncTarget();
          if (targetBook && !this.disposed && this.epochGuard.isCurrent(capturedEpoch)) {
            const wbResult = await this.worldbook.syncCatalogToWorldbook(updatedCatalog, targetBook, {
              isolationKey,
            });
            extraMeta['worldbookSynced'] = wbResult.ok;
          }

          if (
            chatId &&
            (this.settings.getSnapshot().globalMeta.summaryVectorIndexModeGlobal || this.vector.getConfig().enabled) &&
            !this.disposed &&
            this.epochGuard.isCurrent(capturedEpoch)
          ) {
            const vecResult = await this.vector.syncChronicleIndex({
              chatId,
              isolationKey,
              catalog: updatedCatalog,
              signal: controller.signal,
            });
            extraMeta['vectorSynced'] = vecResult.ok;
            if (vecResult.pausedByRecall) {
              extraMeta['vectorPausedByRecall'] = true;
            }
          }
        }

        if (!this.disposed && this.epochGuard.isCurrent(capturedEpoch)) {
          const optSettings = this.optimization.getOptimizationSettings();
          if (optSettings.enabled && optSettings.autoApply) {
            const recentContext = collectRecentMessages(chat.slice(0, floorIndex)).join('\n');
            const optResult = await this.optimization.optimizeContent({
              messageId: String(floorIndex),
              content: message.mes,
              recentContext,
              signal: controller.signal,
            });
            extraMeta['optimizationStatus'] = optResult.status;
            if (
              optResult.status === 'ok'
              && optResult.selectedContent
              && !this.disposed
              && this.epochGuard.isCurrent(capturedEpoch)
            ) {
              const latestChat = this.host.getChat();
              if (floorIndex >= 0 && floorIndex < latestChat.length) {
                const nextMessages = latestChat.slice();
                const currentMsg = nextMessages[floorIndex];
                if (currentMsg) {
                  nextMessages[floorIndex] = { ...currentMsg, mes: optResult.selectedContent };
                  this.lastAutoFillEchoFingerprint = buildEchoFingerprint(
                    floorIndex,
                    optResult.selectedContent,
                  );
                  const written = await this.host.setChatMessages(nextMessages, {
                    refresh: 'affected',
                  });
                  extraMeta['optimizationApplied'] = written;
                }
              }
            }
          }
        }
      } finally {
        if (this.activeFillAbort === controller) {
          this.activeFillAbort = null;
        }
      }
    } catch (error: unknown) {
      extraMeta['error'] = errorMessage(error);
      this.logger.error(`[HostEventRouter] handleGenerationEnded failed: ${errorMessage(error)}`);
    } finally {
      span.end(extraMeta);
    }
  }

  async handleChatMutated(reason: 'deleted' | 'swiped' | 'edited'): Promise<void> {
    if (this.disposed) return;
    this.mutationScheduler.cancel();
    this.pendingMutationReason = null;

    const span = this.tracer.startSpan('event.chat_mutated', { reason });
    const extraMeta: Record<string, unknown> = {};

    try {
      this.abortActiveFill();
      const nextEpoch = this.epochGuard.advance();
      extraMeta['epoch'] = nextEpoch;

      this.lastFilledFloorIndex = -1;
      this.lastAutoFillEchoFingerprint = null;

      const loadSpan = this.tracer.startSpan(
        'table.load_chat_session',
        { reason: `chat_mutated:${reason}` },
        span.runId,
      );
      try {
        const state = await this.table.loadChatSession();
        loadSpan.end({ ok: true, ready: state.ready, origin: state.origin });
        extraMeta['ready'] = state.ready;
      } catch (error: unknown) {
        loadSpan.end({ ok: false, error: errorMessage(error) });
        throw error;
      }
    } catch (error: unknown) {
      extraMeta['error'] = errorMessage(error);
      this.logger.error(`[HostEventRouter] handleChatMutated(${reason}) failed: ${errorMessage(error)}`);
    } finally {
      span.end(extraMeta);
    }
  }

  private handleGenerationStarted(type?: unknown, options?: unknown, dryRun?: unknown): void {
    if (this.disposed) return;
    if (isDryRunFlag(type, options, dryRun)) {
      this.lastGenerationDryRun = true;
      return;
    }
    this.lastGenerationDryRun = false;
    this.preGenExecutedForTurn = false;
    this.wasStoppedByUser = false;
    this.isGenerating = true;
    this.lastGenerationType = extractGenerationType(type, options);
  }

  private handleGenerationStopped(): void {
    if (this.disposed) return;
    this.wasStoppedByUser = true;
    this.isGenerating = false;
    this.preGenExecutedForTurn = false;
    this.completionCompat?.clearTurnInjections();
    this.abortActiveFill();
  }

  private async handleChatDeleted(deletedChatId?: string): Promise<void> {
    if (this.disposed || !deletedChatId) return;
    const span = this.tracer.startSpan('event.chat_deleted', { chatId: deletedChatId });
    try {
      const isolationKey = this.settings.getActiveIsolationCode();
      this.vector.clearScopeCache(deletedChatId, isolationKey);
      span.end({ ok: true, isolationKey });
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] clearScopeCache failed for "${deletedChatId}": ${errorMessage(error)}`);
      span.end({ ok: false, error: errorMessage(error) });
    }
  }

  private scheduleChatMutation(reason: 'deleted' | 'swiped' | 'edited'): void {
    if (this.disposed) return;
    this.pendingMutationReason = reason;
    this.mutationScheduler.schedule();
  }

  private abortActiveFill(): void {
    if (this.activeFillAbort) {
      this.activeFillAbort.abort();
      this.activeFillAbort = null;
    }
  }

  private async waitForLatestAiFloor(
    capturedEpoch: EpochToken,
  ): Promise<{ chat: ChatMessageRecord[]; floorIndex: number; message: ChatMessageRecord & { mes: string } } | null> {
    for (let attempt = 0; attempt <= this.materializationRetries; attempt += 1) {
      if (this.disposed || !this.epochGuard.isCurrent(capturedEpoch)) {
        return null;
      }

      const chat = this.host.getChat();
      if (chat.length > 0) {
        const floorIndex = chat.length - 1;
        const latest = chat[floorIndex];
        if (isMaterializedAiMessage(latest)) {
          return { chat, floorIndex, message: latest };
        }
      }

      if (attempt < this.materializationRetries) {
        await this.sleep(this.materializationRetryDelayMs);
      }
    }
    return null;
  }

  private async resolveWorldbookAutoSyncTarget(): Promise<string | null> {
    const sections = this.settings.getActiveProfile().sections;
    const raw = sections['worldbookConfig'] ?? sections['worldbook'] ?? sections['worldbookSettings'];
    if (!isRecord(raw)) return null;
    if (raw['autoSync'] === false) return null;

    const explicitTargetRaw = raw['targetBook'] ?? raw['injectionTarget'];
    const explicitTarget = typeof explicitTargetRaw === 'string' ? explicitTargetRaw.trim() : '';
    if (explicitTarget.length > 0 && explicitTarget !== 'character') {
      return explicitTarget;
    }

    if (this.host.isWorldbookAvailable()) {
      const binding = await this.host.getCharacterWorldbookBinding();
      if (binding.primary && binding.primary.trim().length > 0) {
        return binding.primary.trim();
      }
    }

    return null;
  }
}
