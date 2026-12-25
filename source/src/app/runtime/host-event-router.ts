/**
 * app/runtime/host-event-router.ts — Instance-scoped host event router coordinating
 * lifecycle events across Table, Recall, Plot, Vector, Optimization, and Continuation domains.
 *
 * Key invariants:
 * - `GENERATION_AFTER_COMMANDS` returns its Promise directly so the host awaits planning/recall.
 * - `MESSAGE_SENT` only records user send timestamp/index (never triggers pre-gen).
 * - Optional PlotPendingDisguise floors (default OFF) wrap the full pre-gen wait region.
 * - Bounded `activeGenerations` FIFO queue prevents dryRun `GENERATION_STARTED` from
 *   poisoning subsequent real `GENERATION_ENDED` events.
 * - Content optimization and auto-fill are decoupled across all 4 scheduling modes.
 * - Zero global mutable state, zero `any`, zero `replaceAll`, zero legacy imports.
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
import { getSortedSheets, type TableCatalog, type TableCellValue } from '../../core/table-model';
import type { ISettingsDomain, ITableDomain, RevertedLockItem } from '../../domain/contracts';
import type {
  CollectedWorldbookEntry,
  IPlotDomain,
  IRecallDomain,
  IWorldbookDomain,
  WorldbookReadConfig,
} from '../../domain/m4-contracts';
import type {
  IContinuationDomain,
  IOptimizationDomain,
  IVectorDomain,
  VectorSearchHit,
} from '../../domain/m5-contracts';
import type { ContinuationHostGenerationBridge } from '../../domain/continuation/host-generation-bridge';
import { evaluateAutoFillEligibility } from '../../domain/table/fill-planner';
import { isSummaryOrChronicleSheet } from '../../domain/table/summary-timeline';
import { parseSkillMeta } from '../../domain/worldbook/comment-meta';
import type { TemporaryGreenlightSnapshot } from '../../domain/worldbook/agent-skill-engine';
import {
  HOST_EVENT_NAMES,
  type HostEventKey,
  type IHostEventRouter,
  type IPerformanceTracer,
} from '../contracts';
import type { MvuAnalysisGate } from './mvu-analysis-gate';
import {
  DECISION_RECALL_PENDING_NOTICE,
  LOCAL_RECALL_PENDING_NOTICE,
  PLOT_PENDING_NOTICE,
  SUMMARY_RECALL_PENDING_NOTICE,
  beginPlotPendingDisguise,
  restorePlotDraft,
  shouldBeginPlotPendingDisguise,
  type PendingDisguiseNotice,
  type PlotPendingDisguiseHandle,
} from './plot-pending-disguise';

export const DEFAULT_MATERIALIZATION_RETRIES = 3;
export const DEFAULT_MATERIALIZATION_RETRY_DELAY_MS = 100;
export const DEFAULT_MUTATION_DEBOUNCE_MS = 150;
export const SELF_HOST_STOP_WINDOW_MS = 2_000;
export const MAX_ACTIVE_GENERATIONS = 32;
const RECENT_CONTEXT_FLOOR_LIMIT = 10;

const SUMMARY_RECALL_FAILED_STOP_NOTICE = '交火纪要召回失败，本次生成已停止。请检查向量服务后点击“重新生成”重试。';

export type RouterNoticeLevel = 'info' | 'warning' | 'error';

export interface ManualOptimizationReviewEvent {
  readonly floorIndex: number;
  readonly message: ChatMessageRecord & { mes: string };
  readonly recentContext: string;
}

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
  readonly mvuGate?: MvuAnalysisGate;
  readonly continuationBridge?: ContinuationHostGenerationBridge;
  readonly onFillRunEnded?: () => void;
  readonly onNotice?: (level: RouterNoticeLevel, message: string, title: string) => void;
  readonly onManualOptimizationReview?: (event: ManualOptimizationReviewEvent) => void;
  readonly onBeforeGenerationInitCheck?: (params: {
    readonly generationType: string | null;
    readonly chatId: string | null;
  }) => void | Promise<void>;
  readonly getDocument?: () => Document | null;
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
  }): Promise<{
    ok: boolean;
    epoch: EpochToken;
    groupsProcessed: number;
    results?: readonly { revertedLockItems?: readonly RevertedLockItem[] }[];
  }>;
}

interface VectorCrossfireWriter {
  writeCrossfireSummaryIndexToWorldbook(options: {
    readonly targetBook: string;
    readonly hits: readonly VectorSearchHit[];
    readonly recentFixedRows?: readonly { readonly rowKey: string; readonly text: string }[];
    readonly totalRowCount?: number;
    readonly force?: boolean;
  }): Promise<{ readonly ok: boolean; readonly skippedReason?: string }>;
}

interface WorldbookAgentGreenlightHost {
  grantTemporaryGreenlights(
    selectedEntries: readonly CollectedWorldbookEntry[],
  ): Promise<TemporaryGreenlightSnapshot[]>;
  restoreTemporaryGreenlights(
    snapshots: readonly TemporaryGreenlightSnapshot[],
  ): Promise<number>;
  buildSelectedEntriesPromptBlock(selectedEntries: readonly CollectedWorldbookEntry[]): string;
}

interface TableFlightModeReader {
  getFlightModeState(): { enabled?: boolean; active?: boolean };
}

interface TableBatchUpdater {
  batchUpdateRows(
    sheetKey: string,
    updates: readonly { readonly rowId: string; readonly values: readonly TableCellValue[] }[],
    messageIndex?: number,
  ): Promise<unknown>;
}

interface TableFramePruner {
  pruneFramesBeyondRetainLayers(retainCount: number): Promise<{ prunedCount: number; promotedBoundaryIndex: number | null }>;
}

interface ContinuationPersistenceHost {
  loadFromHost(chatId?: string | null): unknown;
}

interface ActiveGenerationEntry {
  readonly type: string | null;
  readonly dryRun: boolean;
  readonly startedAt: number;
}

function hasRunFillBatch(table: ITableDomain): table is ITableDomain & FillBatchRunner {
  return typeof (table as Partial<FillBatchRunner>).runFillBatch === 'function';
}

function hasCrossfireWriter(vector: IVectorDomain): vector is IVectorDomain & VectorCrossfireWriter {
  return typeof (vector as Partial<VectorCrossfireWriter>).writeCrossfireSummaryIndexToWorldbook === 'function';
}

function hasAgentGreenlightHost(
  worldbook: IWorldbookDomain,
): worldbook is IWorldbookDomain & Partial<WorldbookAgentGreenlightHost> {
  return (
    typeof (worldbook as Partial<WorldbookAgentGreenlightHost>).grantTemporaryGreenlights === 'function'
    || typeof (worldbook as Partial<WorldbookAgentGreenlightHost>).buildSelectedEntriesPromptBlock === 'function'
  );
}

function isFlightModeActive(table: ITableDomain): boolean {
  const reader = table as Partial<TableFlightModeReader>;
  if (typeof reader.getFlightModeState !== 'function') return false;
  try {
    const state = reader.getFlightModeState();
    return state?.enabled === true || state?.active === true;
  } catch {
    return false;
  }
}

function hasBatchUpdateRows(table: ITableDomain): table is ITableDomain & TableBatchUpdater {
  return typeof (table as Partial<TableBatchUpdater>).batchUpdateRows === 'function';
}

function hasPruneFrames(table: ITableDomain): table is ITableDomain & TableFramePruner {
  return typeof (table as Partial<TableFramePruner>).pruneFramesBeyondRetainLayers === 'function';
}

function hasContinuationLoader(
  continuation: IContinuationDomain,
): continuation is IContinuationDomain & ContinuationPersistenceHost {
  return typeof (continuation as Partial<ContinuationPersistenceHost>).loadFromHost === 'function';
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

function isQuietLikeGeneration(type: unknown, params?: unknown): boolean {
  const norm = typeof type === 'string' ? type.trim().toLowerCase() : '';
  if (norm === 'quiet') return true;
  if (isRecord(type)) {
    if (type['quiet'] === true || type['isQuiet'] === true || type['is_quiet'] === true) {
      return true;
    }
    const qPrompt = type['quiet_prompt'];
    if (typeof qPrompt === 'string' && qPrompt.trim().length > 0) return true;
  }
  if (isRecord(params)) {
    if (params['quiet'] === true || params['isQuiet'] === true || params['is_quiet'] === true) {
      return true;
    }
    const qPrompt = params['quiet_prompt'];
    if (typeof qPrompt === 'string' && qPrompt.trim().length > 0) return true;
  }
  return false;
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

function countAiFloors(chat: readonly ChatMessageRecord[]): number {
  let count = 0;
  for (const msg of chat) {
    if (isAiFloor(msg)) count += 1;
  }
  return count;
}

function isMaterializedAiMessage(msg: ChatMessageRecord | undefined): msg is ChatMessageRecord & { mes: string } {
  if (!isAiFloor(msg)) return false;
  return typeof msg.mes === 'string' && msg.mes.trim().length > 0;
}

function hasAnySheetRows(catalog: TableCatalog | null): boolean {
  if (!catalog) return false;
  for (const entry of getSortedSheets(catalog)) {
    if (Array.isArray(entry.sheet.content) && entry.sheet.content.length > 1) {
      return true;
    }
  }
  return false;
}

function extractRecentFixedChronicleRows(
  catalog: TableCatalog | null,
  count: number,
): { rowKey: string; text: string }[] {
  if (!catalog || count <= 0) return [];
  const sheets = getSortedSheets(catalog);
  const chronicle = sheets.find(entry => isSummaryOrChronicleSheet(entry.sheet));
  if (!chronicle) return [];
  const content = chronicle.sheet.content;
  if (!Array.isArray(content) || content.length <= 1) return [];
  const headers = content[0] ?? [];
  const rows: { rowKey: string; text: string }[] = [];
  const start = Math.max(1, content.length - count);
  for (let r = start; r < content.length; r += 1) {
    const row = content[r];
    if (!Array.isArray(row)) continue;
    const rowKey = String(row[0] ?? `row_${r}`).trim() || `row_${r}`;
    const parts: string[] = [];
    for (let c = 1; c < row.length; c += 1) {
      const val = row[c];
      if (val === null || val === undefined || String(val).trim() === '') continue;
      const label = headers[c] !== null && headers[c] !== undefined ? String(headers[c]).trim() : '';
      parts.push(label ? `${label}: ${String(val).trim()}` : String(val).trim());
    }
    const text = parts.join(' | ').trim();
    if (text) rows.push({ rowKey, text });
  }
  return rows;
}

function countChronicleRows(catalog: TableCatalog | null): number | undefined {
  if (!catalog) return undefined;
  const chronicle = getSortedSheets(catalog).find(entry => isSummaryOrChronicleSheet(entry.sheet));
  if (!chronicle || !Array.isArray(chronicle.sheet.content)) return undefined;
  return Math.max(0, chronicle.sheet.content.length - 1);
}

function readRetainRecentLayers(sections: Readonly<Record<string, unknown>>): number {
  const raw = sections['storageSettings'] ?? sections['dataSettings'] ?? sections['tableSettings'];
  if (!isRecord(raw)) return 0;
  const val = Number(raw['retainRecentLayers'] ?? raw['maxRetainLayers'] ?? 0);
  if (!Number.isFinite(val) || val <= 0) return 0;
  return Math.floor(val);
}

function isRecordWithId(target: EventTarget | null, id: string): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { id?: string; closest?: (sel: string) => Element | null };
  if (el.id === id) return true;
  if (typeof el.closest === 'function') {
    return Boolean(el.closest(`#${id}`));
  }
  return false;
}

/**
 * Coordinates host events across all vnext domains with epoch guards,
 * paired generation queue, MVU deferral gate, decoupled optimization/fill,
 * optional PlotPendingDisguise floors, and structured performance spans.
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
  private readonly mvuGate: MvuAnalysisGate | undefined;
  private readonly continuationBridge: ContinuationHostGenerationBridge | undefined;
  private readonly onFillRunEnded: (() => void) | undefined;
  private readonly onNotice: HostEventRouterOptions['onNotice'];
  private readonly onManualOptimizationReview: HostEventRouterOptions['onManualOptimizationReview'];
  private readonly onBeforeGenerationInitCheck: HostEventRouterOptions['onBeforeGenerationInitCheck'];
  private readonly getDocument: (() => Document | null) | undefined;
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
  private activeGreenlightSnapshots: TemporaryGreenlightSnapshot[] = [];
  private running = false;
  private disposed = false;

  // Instance-scoped generation-gate flags (zero global mutable state).
  private readonly activeGenerations: ActiveGenerationEntry[] = [];
  private wasStoppedByUser = false;
  private selfHostStopAt = 0;
  private stoppedSendRetry = false;
  private regenerateAwaitingDeletion = false;
  private lastUserSendAt = 0;
  private lastUserMessageIndex = -1;
  private lastAutoFillEchoFingerprint: string | null = null;
  private lastFilledFloorIndex = -1;
  private readonly sheetLastTrackedAiFloor = new Map<string, number>();
  private fillInFlight = false;
  private pendingFillRerun = false;
  private pendingMutationReason: 'deleted' | 'swiped' | 'edited' | null = null;
  private readonly lastCompressedRowHashes = new Map<string, string>();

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
    this.mvuGate = options.mvuGate;
    this.continuationBridge = options.continuationBridge;
    this.onFillRunEnded = options.onFillRunEnded;
    this.onNotice = options.onNotice;
    this.onManualOptimizationReview = options.onManualOptimizationReview;
    this.onBeforeGenerationInitCheck = options.onBeforeGenerationInitCheck;
    this.getDocument = options.getDocument;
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
    stoppedSendRetry: boolean;
    regenerateAwaitingDeletion: boolean;
    lastUserSendAt: number;
    lastUserMessageIndex: number;
    lastFilledFloorIndex: number;
    lastGenerationType: string | null;
    lastAutoFillEchoFingerprint: string | null;
    activeGenerationCount: number;
  }> {
    const latest = this.activeGenerations.length > 0
      ? this.activeGenerations[this.activeGenerations.length - 1]
      : undefined;
    return {
      isGenerating: this.activeGenerations.some(entry => !entry.dryRun),
      wasStoppedByUser: this.wasStoppedByUser,
      stoppedSendRetry: this.stoppedSendRetry,
      regenerateAwaitingDeletion: this.regenerateAwaitingDeletion,
      lastUserSendAt: this.lastUserSendAt,
      lastUserMessageIndex: this.lastUserMessageIndex,
      lastFilledFloorIndex: this.lastFilledFloorIndex,
      lastGenerationType: latest ? latest.type : null,
      lastAutoFillEchoFingerprint: this.lastAutoFillEchoFingerprint,
      activeGenerationCount: this.activeGenerations.length,
    };
  }

  markStoppedSendForRetry(): void {
    this.stoppedSendRetry = true;
  }

  clearStoppedSendRetry(): void {
    this.stoppedSendRetry = false;
  }

  isRetryOfStoppedSend(type: unknown): boolean {
    if (!this.stoppedSendRetry) return false;
    const norm = typeof type === 'string' ? type.trim().toLowerCase() : '';
    return norm === 'regenerate';
  }

  private resolveDocument(): Document | null {
    if (this.getDocument) {
      return this.getDocument();
    }
    const win = this.getWindow ? this.getWindow() : null;
    if (win && isRecord(win['document'])) {
      return win['document'] as unknown as Document;
    }
    if (typeof document !== 'undefined') {
      return document;
    }
    return null;
  }

  private stopHostGenerationInternally(): void {
    this.selfHostStopAt = this.clock.now();
    this.host.stopGeneration();
  }

  private async restoreActiveGreenlights(): Promise<void> {
    if (this.activeGreenlightSnapshots.length === 0) return;
    const snapshots = this.activeGreenlightSnapshots;
    this.activeGreenlightSnapshots = [];
    if (hasAgentGreenlightHost(this.worldbook) && typeof this.worldbook.restoreTemporaryGreenlights === 'function') {
      try {
        await this.worldbook.restoreTemporaryGreenlights(snapshots);
      } catch (error: unknown) {
        this.logger.warn(`[HostEventRouter] Failed to restore temporary greenlights: ${errorMessage(error)}`);
      }
    }
  }

  private installDocumentSendIntentCapture(): void {
    const doc = this.resolveDocument();
    if (!doc || typeof doc.addEventListener !== 'function') return;

    const onClick = (event: Event): void => {
      if (isRecordWithId(event.target, 'send_but')) {
        this.lastUserSendAt = this.clock.now();
      }
    };
    const onKeydown = (event: Event): void => {
      const ke = event as KeyboardEvent;
      if (ke.isComposing || ke.keyCode === 229 || ke.shiftKey) return;
      if (ke.key !== 'Enter' && ke.key !== 'NumpadEnter') return;
      if (isRecordWithId(event.target, 'send_textarea')) {
        this.lastUserSendAt = this.clock.now();
      }
    };

    doc.addEventListener('click', onClick, true);
    doc.addEventListener('keydown', onKeydown, true);
    this.unsubscribers.push(() => {
      doc.removeEventListener('click', onClick, true);
      doc.removeEventListener('keydown', onKeydown, true);
    });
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
      listener: (...args: unknown[]) => void | Promise<void> | unknown,
      options?: { priority?: 'normal' | 'first' | 'last' },
    ): void => {
      const unsub = this.host.onHostEvent(resolveName(key), listener, options);
      this.unsubscribers.push(unsub);
    };

    if (this.mvuGate) {
      this.unsubscribers.push(this.mvuGate.attach());
    }
    this.installDocumentSendIntentCapture();

    subscribe('CHAT_CHANGED', (...args) => {
      return this.handleChatChanged(extractChatIdArg(args));
    });
    subscribe('CHAT_DELETED', (...args) => {
      return this.handleChatDeleted(extractChatIdArg(args));
    });
    subscribe('GROUP_CHAT_DELETED', (...args) => {
      return this.handleChatDeleted(extractChatIdArg(args));
    });
    subscribe('GENERATION_STARTED', (type, options, dryRun) => {
      this.handleGenerationStarted(type, options, dryRun);
    });
    // MUST return the Promise (no `void`, no `priority: 'first'`) so the host awaits
    // recall / plot progression before reading `#send_textarea` and generating.
    subscribe('GENERATION_AFTER_COMMANDS', (type, options, dryRun) => {
      return this.handleGenerationAfterCommands(type, options, dryRun);
    });
    subscribe('GENERATION_STOPPED', () => {
      this.handleGenerationStopped();
    });
    subscribe('MESSAGE_SENT', (index) => {
      return this.handleMessageSent(extractMessageIndexArg(index));
    });
    subscribe('GENERATION_ENDED', (data) => {
      return this.handleGenerationEnded(data);
    }, { priority: 'first' });
    subscribe('MESSAGE_DELETED', () => {
      if (this.regenerateAwaitingDeletion) {
        this.regenerateAwaitingDeletion = false;
        this.mutationScheduler.cancel();
        this.pendingMutationReason = null;
        return this.handleChatMutated('deleted');
      }
      this.scheduleChatMutation('deleted');
      return undefined;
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
    void this.restoreActiveGreenlights();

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
    const resolvedChatId = chatId ?? this.host.getChatId();
    const span = this.tracer.startSpan('event.chat_changed', {
      chatId: resolvedChatId,
    });
    const extraMeta: Record<string, unknown> = {};

    try {
      this.plot.abortActiveRun();
      this.optimization.stopAutoCompression();
      this.optimization.cancelContentOptimization?.('chat_changed');
      this.abortActiveFill();
      await this.restoreActiveGreenlights();

      const nextEpoch = this.epochGuard.advance();
      extraMeta['epoch'] = nextEpoch;

      this.mutationScheduler.cancel();
      this.pendingMutationReason = null;

      this.activeGenerations.length = 0;
      this.wasStoppedByUser = false;
      this.stoppedSendRetry = false;
      this.regenerateAwaitingDeletion = false;
      this.lastAutoFillEchoFingerprint = null;
      this.lastFilledFloorIndex = -1;
      this.sheetLastTrackedAiFloor.clear();
      this.lastCompressedRowHashes.clear();
      this.pendingFillRerun = false;

      this.mvuGate?.resetChat(resolvedChatId);
      this.continuationBridge?.invalidateChat(resolvedChatId ?? undefined);
      this.completionCompat?.clearTurnInjections();
      this.host.setExtensionPrompt?.('udb_recall', '');
      this.host.setExtensionPrompt?.('udb_plot', '');

      for (const session of this.continuation.listSessions()) {
        if (session.status === 'running') {
          this.continuation.pause(session.sessionId);
        }
      }

      restorePlotDraft({
        host: this.host,
        chatId: resolvedChatId,
        isolationKey: this.settings.getActiveIsolationCode(),
      });

      const loadSpan = this.tracer.startSpan(
        'table.load_chat_session',
        { reason: 'chat_changed', chatId: resolvedChatId },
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

      if (hasContinuationLoader(this.continuation)) {
        try {
          this.continuation.loadFromHost(resolvedChatId);
        } catch (error: unknown) {
          this.logger.warn(`[HostEventRouter] continuation.loadFromHost failed: ${errorMessage(error)}`);
        }
      }

      if (!this.disposed && this.epochGuard.isCurrent(nextEpoch)) {
        await this.refreshTargetWorldbook({
          suppressInGreeting: this.host.getChatLength() <= 1,
        });
      }
    } catch (error: unknown) {
      extraMeta['error'] = errorMessage(error);
      this.logger.error(`[HostEventRouter] handleChatChanged failed: ${errorMessage(error)}`);
    } finally {
      span.end(extraMeta);
    }
  }

  /**
   * `MESSAGE_SENT` ONLY records user send timestamp and message index.
   * Pre-generation planning/recall runs exclusively inside `GENERATION_AFTER_COMMANDS`.
   */
  async handleMessageSent(messageIndex?: number): Promise<void> {
    if (this.disposed) return;
    this.lastUserSendAt = this.clock.now();
    if (messageIndex !== undefined) {
      this.lastUserMessageIndex = messageIndex;
    }
  }

  async handleGenerationAfterCommands(type?: unknown, params?: unknown, dryRun?: unknown): Promise<void> {
    if (this.disposed) return;
    const paramsRec = isRecord(params) ? params : null;
    if (isDryRunFlag(type, params, dryRun)) return;
    if (paramsRec && paramsRec['_qrf_processed_by_hook']) return;
    if (isQuietLikeGeneration(type, params)) return;
    if (paramsRec && paramsRec['automatic_trigger'] === true) return;
    if (paramsRec && paramsRec['agentResume'] === true) return;

    const genType = extractGenerationType(type, params);
    if (genType === 'swipe' || genType === 'impersonate' || genType === 'agent_resume' || genType === 'quiet') {
      return;
    }

    const retryOfStoppedSend = this.isRetryOfStoppedSend(genType);
    this.clearStoppedSendRetry();
    if (genType === 'regenerate' && !retryOfStoppedSend) {
      return;
    }

    const capturedEpoch = this.epochGuard.current();
    const capturedChatId = this.host.getChatId();
    const capturedIsolation = this.settings.getActiveIsolationCode();
    const isScopeActive = (): boolean =>
      !this.disposed
      && this.epochGuard.isCurrent(capturedEpoch)
      && this.host.getChatId() === capturedChatId
      && this.settings.getActiveIsolationCode() === capturedIsolation;

    const span = this.tracer.startSpan('event.generation_after_commands', { genType });
    const extraMeta: Record<string, unknown> = { epoch: capturedEpoch };

    let disguise: PlotPendingDisguiseHandle | null = null;
    const pendingTextInBox = this.host.getSendTextareaValue?.() ?? '';
    let textForHost = pendingTextInBox;

    try {
      if (this.onBeforeGenerationInitCheck) {
        await this.onBeforeGenerationInitCheck({ generationType: genType, chatId: capturedChatId });
        if (!isScopeActive()) return;
      }

      const snapshot = this.settings.getSnapshot();
      const sections = this.settings.getActiveProfile().sections;
      const plotSection = isRecord(sections['plotSettings']) ? sections['plotSettings'] : null;
      const pendingDisguiseEnabled = plotSection?.['pendingDisguiseEnabled'] === true;

      const flightActive = isFlightModeActive(this.table);
      const shouldRunVector = !flightActive
        && snapshot.globalMeta.summaryVectorIndexModeGlobal === true
        && !this.recall.shouldPauseVectorAutoRecall();

      const standaloneActive = !flightActive && this.recall.isStandaloneActive();
      const plotEnabled = !flightActive
        && snapshot.globalMeta.plotEnabledGlobal === true
        && (plotSection === null || plotSection['enabled'] !== false);
      const shouldRunPlanning = standaloneActive || plotEnabled;
      const shouldRunAgent = this.worldbook.getAgentControlMode() === 'agent';

      if (!shouldRunVector && !shouldRunPlanning && !shouldRunAgent) {
        extraMeta['mode'] = flightActive ? 'flight_mode_skip' : 'noop';
        return;
      }

      const chatAtStart = this.host.getChat();
      const lastAtStart = chatAtStart.length > 0 ? chatAtStart[chatAtStart.length - 1] : undefined;
      const lastIsUserFloor = lastAtStart?.is_user === true;
      const doc = this.resolveDocument();

      const beginDisguiseIfAllowed = (notice: PendingDisguiseNotice, text: string): void => {
        if (disguise || !doc) return;
        if (!shouldBeginPlotPendingDisguise({
          disguiseEnabled: pendingDisguiseEnabled,
          generationType: genType ?? type,
          lastIsUserFloor,
          text,
        })) {
          return;
        }
        disguise = beginPlotPendingDisguise(text, {
          notice,
          host: this.host,
          documentRef: doc,
          isolationKey: capturedIsolation,
          getIsolationKey: () => this.settings.getActiveIsolationCode(),
          getWindow: this.getWindow,
          onNotice: this.onNotice,
          clock: this.clock,
          logger: this.logger,
        });
      };

      const planningNotice: PendingDisguiseNotice = !standaloneActive
        ? PLOT_PENDING_NOTICE
        : (this.recall.getSettings()?.engine === 'local'
            ? LOCAL_RECALL_PENDING_NOTICE
            : DECISION_RECALL_PENDING_NOTICE);

      // ── Step 1: Crossfire vector recall (runs BEFORE planning, aligned with d681465c) ──
      if (shouldRunVector) {
        const promptFallbackText = paramsRec && typeof paramsRec['prompt'] === 'string'
          ? paramsRec['prompt'].slice(-500)
          : '';
        const vectorQuery = lastIsUserFloor
          ? String(lastAtStart?.mes ?? '')
          : String(pendingTextInBox || promptFallbackText);

        beginDisguiseIfAllowed(SUMMARY_RECALL_PENDING_NOTICE, pendingTextInBox);

        if (!capturedChatId) {
          extraMeta['vectorSkipped'] = 'missing_chat_id';
        } else {
          try {
            const vecResult = await this.vector.search({
              chatId: capturedChatId,
              isolationKey: capturedIsolation,
              query: vectorQuery,
            });
            extraMeta['vectorHitCount'] = vecResult.hits.length;
            if (!isScopeActive()) return;

            if (!vecResult.ok && !vecResult.pausedByRecall) {
              this.stopHostGenerationInternally();
              this.markStoppedSendForRetry();
              this.onNotice?.('error', SUMMARY_RECALL_FAILED_STOP_NOTICE, '交火召回失败');
              extraMeta['vectorStopped'] = true;
              return;
            }

            if (vecResult.ok && hasCrossfireWriter(this.vector)) {
              const targetBook = await this.resolveWorldbookAutoSyncTarget();
              if (targetBook && isScopeActive()) {
                const catalog = this.table.getCatalog();
                const recentFixedCount = this.vector.getConfig().recentFixedInjectCount ?? 0;
                const recentFixedRows = extractRecentFixedChronicleRows(catalog, recentFixedCount);
                const writeRes = await this.vector.writeCrossfireSummaryIndexToWorldbook({
                  targetBook,
                  hits: vecResult.hits,
                  recentFixedRows,
                  totalRowCount: countChronicleRows(catalog),
                });
                extraMeta['crossfireIndexOk'] = writeRes.ok;
                if (!writeRes.ok && writeRes.skippedReason !== 'worldbook_unavailable') {
                  this.stopHostGenerationInternally();
                  this.markStoppedSendForRetry();
                  this.onNotice?.('error', SUMMARY_RECALL_FAILED_STOP_NOTICE, '交火召回失败');
                  extraMeta['vectorStopped'] = true;
                  return;
                }
              }
            }
          } catch (error: unknown) {
            if (!isScopeActive()) return;
            this.logger.warn(`[HostEventRouter] Crossfire vector recall failed: ${errorMessage(error)}`);
            this.stopHostGenerationInternally();
            this.markStoppedSendForRetry();
            this.onNotice?.('error', SUMMARY_RECALL_FAILED_STOP_NOTICE, '交火召回失败');
            extraMeta['vectorStopped'] = true;
            return;
          }
        }
      }

      // ── Step 2: Planning slot (standalone recall OR plot progression) ──
      let userInputForAgent = pendingTextInBox;
      const recentMessages = collectRecentMessages(this.host.getChat());
      if (shouldRunPlanning) {
        const catalog = this.table.getCatalog();
        const runPlanning = async (userInput: string): Promise<{
          action: 'planned' | 'failed' | 'aborted' | 'skipped';
          finalMessage?: string;
          restoreText?: string;
          apiRetriesExhausted?: boolean;
          blocked?: boolean;
          manual?: boolean;
        }> => {
          if (standaloneActive) {
            extraMeta['mode'] = 'standalone_recall';
            const recallResult = await this.recall.runRecall({
              userInput,
              recentMessages,
              catalog,
            });
            extraMeta['recallStatus'] = recallResult.status;
            if (recallResult.status === 'aborted') {
              return { action: 'aborted', manual: true, restoreText: userInput };
            }
            if (recallResult.status === 'error') {
              return { action: 'failed', apiRetriesExhausted: true, restoreText: userInput };
            }
            if (recallResult.formattedBlock.trim().length > 0) {
              return {
                action: 'planned',
                finalMessage: userInput
                  ? `${userInput}\n\n${recallResult.formattedBlock}`
                  : recallResult.formattedBlock,
              };
            }
            return { action: 'skipped' };
          }

          extraMeta['mode'] = 'plot_progression';
          const wbConfig = buildWorldbookReadConfigFromSections(sections);
          const wbMatchText = [userInput, ...recentMessages].join('\n');
          const wbContext = await this.worldbook.collectWorldbookContext(wbConfig, wbMatchText);
          const plotResult = await this.plot.runPlotProgression({
            userInput,
            recentMessages,
            worldbookText: wbContext.formattedText,
            catalog,
          });
          extraMeta['plotStatus'] = plotResult.status;
          if (plotResult.status === 'aborted') {
            return { action: 'aborted', manual: true, restoreText: userInput };
          }
          if (plotResult.status === 'error') {
            return {
              action: 'failed',
              apiRetriesExhausted: plotResult.apiRetriesExhausted,
              blocked: plotResult.blocked,
              restoreText: userInput,
            };
          }
          if (plotResult.finalInjectionText.trim().length > 0) {
            return {
              action: 'planned',
              finalMessage: userInput
                ? `${userInput}\n\n${plotResult.finalInjectionText}`
                : plotResult.finalInjectionText,
            };
          }
          return { action: 'skipped' };
        };

        const chatNow = this.host.getChat();
        const lastIndex = chatNow.length - 1;
        const lastMessage = lastIndex >= 0 ? chatNow[lastIndex] : undefined;

        if (lastMessage && lastMessage.is_user === true) {
          // ── Strategy 1: last floor is already a user floor ──
          const originalMessage = String(lastMessage.mes ?? '');
          userInputForAgent = originalMessage;
          const s1 = await runPlanning(originalMessage);
          if (!isScopeActive()) return;

          if (s1.action === 'planned' && s1.finalMessage !== undefined) {
            if (paramsRec) paramsRec['prompt'] = s1.finalMessage;
            lastMessage.mes = s1.finalMessage;
            this.host.emitMessageUpdated?.(lastIndex);
            if (disguise) {
              if ((disguise as PlotPendingDisguiseHandle).originalText === originalMessage) {
                textForHost = '';
              }
            } else if ((this.host.getSendTextareaValue?.() ?? '') === originalMessage) {
              this.host.setSendTextareaValue?.('');
            }
          } else if (
            (s1.action === 'aborted' && s1.manual)
            || (s1.action === 'failed' && (s1.apiRetriesExhausted === true || s1.blocked === true))
          ) {
            this.stopHostGenerationInternally();
            try {
              const latestChat = this.host.getChat();
              const latestTail = latestChat.length > 0 ? latestChat[latestChat.length - 1] : undefined;
              if (
                latestTail === lastMessage
                && latestTail.is_user === true
                && String(latestTail.mes ?? '') === originalMessage
              ) {
                await this.host.deleteLastMessage();
              }
            } catch (error: unknown) {
              this.logger.warn(`[HostEventRouter] Failed to delete user floor after aborted/failed planning: ${errorMessage(error)}`);
            }
            const restore = s1.restoreText || originalMessage;
            if (disguise) {
              textForHost = restore;
            } else {
              this.host.setSendTextareaValue?.(restore);
            }
            return;
          }
        } else {
          // ── Strategy 2: regular send textarea text ──
          const textInBox = disguise
            ? (disguise as PlotPendingDisguiseHandle).originalText
            : (this.host.getSendTextareaValue?.() ?? '');
          userInputForAgent = textInBox;

          if (!disguise) {
            beginDisguiseIfAllowed(planningNotice, textInBox);
          } else {
            (disguise as PlotPendingDisguiseHandle).setNotice(planningNotice);
          }

          const s2 = await runPlanning(textInBox);
          if (!isScopeActive()) return;

          if (s2.action === 'planned' && s2.finalMessage !== undefined) {
            const hasStrategy2Target = typeof this.host.setSendTextareaValue === 'function' || paramsRec !== null;
            if (hasStrategy2Target) {
              textForHost = s2.finalMessage;
              if (!disguise) {
                this.host.setSendTextareaValue?.(s2.finalMessage);
              }
              if (paramsRec) {
                paramsRec['prompt'] = s2.finalMessage;
              }
            } else {
              // Non-browser fallback with no textarea or params writeback target.
              this.completionCompat?.setTurnPromptInjection(s2.finalMessage);
            }
          } else if (
            (s2.action === 'aborted' && s2.manual)
            || (s2.action === 'failed' && (s2.apiRetriesExhausted === true || s2.blocked === true))
          ) {
            this.stopHostGenerationInternally();
            this.markStoppedSendForRetry();
            return;
          }
        }

        this.lastUserSendAt = 0;
      }

      // ── Step 3: Agent worldbook control (supports manual worldbookScope) ──
      if (shouldRunAgent && isScopeActive()) {
        await this.runAgentWorldbookControl({
          sections,
          userInput: userInputForAgent,
          recentContext: recentMessages.join('\n'),
          extraMeta,
          isScopeActive,
        });
      }
    } catch (error: unknown) {
      extraMeta['error'] = errorMessage(error);
      this.logger.error(`[HostEventRouter] handleGenerationAfterCommands failed: ${errorMessage(error)}`);
    } finally {
      (disguise as PlotPendingDisguiseHandle | null)?.release(textForHost);
      span.end(extraMeta);
    }
  }

  private async runAgentWorldbookControl(params: {
    readonly sections: Readonly<Record<string, unknown>>;
    readonly userInput: string;
    readonly recentContext: string;
    readonly extraMeta: Record<string, unknown>;
    readonly isScopeActive: () => boolean;
  }): Promise<void> {
    const bookNames = await this.resolveAgentScopeBookNames(params.sections);
    if (bookNames.length === 0) return;

    try {
      const decision = await this.worldbook.evaluateAgentDecision({
        userInput: params.userInput,
        recentContext: params.recentContext,
        bookNames,
      });
      params.extraMeta['agentDecisionOk'] = decision.ok;
      if (!params.isScopeActive()) return;

      if (!decision.ok) {
        await this.restoreActiveGreenlights();
        return;
      }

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

      if (decision.selectedEntries.length > 0 && hasAgentGreenlightHost(this.worldbook)) {
        if (typeof this.worldbook.grantTemporaryGreenlights === 'function') {
          await this.restoreActiveGreenlights();
          const granted = await this.worldbook.grantTemporaryGreenlights(decision.selectedEntries);
          this.activeGreenlightSnapshots = granted;
          params.extraMeta['agentGreenlightsGranted'] = granted.length;
        } else if (typeof this.worldbook.buildSelectedEntriesPromptBlock === 'function') {
          const block = this.worldbook.buildSelectedEntriesPromptBlock(decision.selectedEntries);
          if (block.trim().length > 0) {
            this.completionCompat?.setTurnPromptInjection(block);
          }
        }
      }
    } catch (error: unknown) {
      params.extraMeta['agentError'] = errorMessage(error);
      this.logger.warn(`[HostEventRouter] Agent worldbook control failed; restoring native state: ${errorMessage(error)}`);
      await this.restoreActiveGreenlights();
    }
  }

  private async resolveAgentScopeBookNames(sections: Readonly<Record<string, unknown>>): Promise<string[]> {
    const agentCtrl = isRecord(sections['agentWorldbookControl']) ? sections['agentWorldbookControl'] : null;
    const scopeRaw = agentCtrl?.['worldbookScope'] ?? agentCtrl?.['manualBookNames'] ?? agentCtrl?.['bookNames'];
    if (Array.isArray(scopeRaw)) {
      const manual = scopeRaw
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map(item => item.trim());
      if (manual.length > 0) return manual;
    }
    if (isRecord(scopeRaw)) {
      const mode = scopeRaw['mode'] ?? scopeRaw['source'];
      const list = scopeRaw['manualBookNames'] ?? scopeRaw['manualSelection'] ?? scopeRaw['bookNames'];
      if (mode === 'manual' && Array.isArray(list)) {
        const manual = list
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map(item => item.trim());
        if (manual.length > 0) return manual;
      }
    }

    const binding = await this.host.getCharacterWorldbookBinding();
    const bookNames: string[] = [];
    if (binding.primary && binding.primary.trim()) bookNames.push(binding.primary.trim());
    for (const extra of binding.additional) {
      const trimmed = extra.trim();
      if (trimmed && !bookNames.includes(trimmed)) bookNames.push(trimmed);
    }
    return bookNames;
  }

  async handleGenerationEnded(generationData?: unknown): Promise<void> {
    if (this.disposed) return;
    const span = this.tracer.startSpan('event.generation_ended');
    const extraMeta: Record<string, unknown> = {};

    const paired = this.activeGenerations.shift();
    const resolvedGenType = extractGenerationType(generationData) ?? paired?.type ?? null;
    this.completionCompat?.clearTurnInjections();
    await this.restoreActiveGreenlights();

    try {
      if (paired?.dryRun === true) {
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

      const chatId = this.host.getChatId() ?? undefined;
      if (this.continuationBridge?.claimsGenerationEnded({ chatId, quietLike: false, dryRun: false })) {
        const outcome = await this.continuationBridge.onGenerationEnded({ chatId });
        extraMeta['continuationAction'] = outcome.action;
        if (outcome.action !== 'ignored') {
          return;
        }
      }

      const optSettings = this.optimization.getOptimizationSettings();
      const ignoreMvuForOpt = optSettings.ignoreMvuUpdate === true;

      if (this.mvuGate && !ignoreMvuForOpt) {
        const gateRes = await this.mvuGate.waitForSettle();
        extraMeta['mvuGateReason'] = gateRes.reason;
        if (gateRes.mergedIntoExisting) {
          extraMeta['skipped'] = 'mvu_merged_duplicate';
          return;
        }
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

      const runOptimization = async (): Promise<string | null> => {
        if (!optSettings.enabled || this.disposed || !this.epochGuard.isCurrent(capturedEpoch)) {
          return null;
        }
        const recentContext = collectRecentMessages(chat.slice(0, floorIndex)).join('\n');
        if (!optSettings.autoApply && !optSettings.seamlessMode) {
          this.onManualOptimizationReview?.({ floorIndex, message, recentContext });
          extraMeta['optimizationStatus'] = 'manual_review';
          return null;
        }
        const optResult = await this.optimization.optimizeContent({
          messageId: String(floorIndex),
          content: message.mes,
          recentContext,
        });
        extraMeta['optimizationStatus'] = optResult.status;
        if (
          optResult.status === 'ok'
          && optResult.selectedContent
          && !this.disposed
          && this.epochGuard.isCurrent(capturedEpoch)
        ) {
          const latestChat = this.host.getChat();
          const currentMsg = latestChat[floorIndex];
          if (currentMsg) {
            currentMsg.mes = optResult.selectedContent;
            if (typeof this.host.emitMessageUpdated === 'function') {
              this.host.emitMessageUpdated(floorIndex);
              await this.host.saveChat();
            } else {
              await this.host.setChatMessages(latestChat, { refresh: 'affected' });
              await this.host.saveChat();
            }
            extraMeta['optimizationApplied'] = true;
            return optResult.selectedContent;
          }
        }
        return null;
      };

      const runAutoFill = async (overrideMessageText?: string): Promise<void> => {
        if (this.mvuGate && ignoreMvuForOpt) {
          const gateRes = await this.mvuGate.waitForSettle();
          extraMeta['mvuGateFillReason'] = gateRes.reason;
          if (gateRes.mergedIntoExisting) {
            extraMeta['fillSkipped'] = 'mvu_merged_duplicate';
            return;
          }
        }
        if (this.disposed || !this.epochGuard.isCurrent(capturedEpoch)) return;
        if (!this.table.getSessionState().ready) {
          extraMeta['fillSkipped'] = 'table_not_ready';
          return;
        }
        const catalog = this.table.getCatalog();
        if (!catalog) {
          extraMeta['fillSkipped'] = 'catalog_missing';
          return;
        }

        if (this.fillInFlight) {
          this.pendingFillRerun = true;
          extraMeta['fillSkipped'] = 'coalesced_into_inflight';
          return;
        }

        const profile = this.settings.getActiveProfile();
        const effectiveMessage = overrideMessageText !== undefined
          ? { ...message, mes: overrideMessageText }
          : message;
        const totalAiFloorCount = countAiFloors(chat);
        const recentEchoFingerprint = buildEchoFingerprint(floorIndex, effectiveMessage.mes);
        const sheetMap: Record<string, number> = {};
        for (const [k, v] of this.sheetLastTrackedAiFloor.entries()) {
          sheetMap[k] = v;
        }

        const decision = evaluateAutoFillEligibility({
          enabled: true,
          latestMessage: effectiveMessage,
          latestFloorIndex: floorIndex,
          lastFilledFloorIndex: this.lastFilledFloorIndex,
          totalAiFloorCount,
          sheetLastTrackedAiFloorMap: sheetMap,
          recentMessageChars: computeRecentMessageChars(chat),
          settings: profile.autoFill,
          catalog,
          recentEchoFingerprint,
          lastEchoFingerprint: this.lastAutoFillEchoFingerprint,
        });

        if (!decision.shouldFill) {
          extraMeta['fillSkipped'] = decision.reason;
          return;
        }

        if (!hasRunFillBatch(this.table)) {
          extraMeta['fillSkipped'] = 'run_fill_batch_unavailable';
          return;
        }

        const controller = new AbortController();
        this.activeFillAbort = controller;
        this.fillInFlight = true;

        try {
          const fillSpan = this.tracer.startSpan(
            'table.auto_fill',
            { floorIndex, targetSheets: decision.eligibleSheetKeys },
            span.runId,
          );
          let fillOk = false;
          const revertedLockItems: RevertedLockItem[] = [];
          try {
            const fillResult = await this.table.runFillBatch({
              mode: 'auto',
              targetSheetKeys: decision.eligibleSheetKeys,
              messageIndex: floorIndex,
              signal: controller.signal,
            });
            fillOk = fillResult.ok;
            if (Array.isArray(fillResult.results)) {
              for (const res of fillResult.results) {
                if (Array.isArray(res.revertedLockItems)) {
                  revertedLockItems.push(...res.revertedLockItems);
                }
              }
            }
            fillSpan.end({ ok: fillResult.ok, groupsProcessed: fillResult.groupsProcessed });
          } catch (error: unknown) {
            fillSpan.end({ ok: false, error: errorMessage(error) });
            throw error;
          }

          if (this.disposed || !this.epochGuard.isCurrent(capturedEpoch)) {
            extraMeta['abortedReason'] = 'stale_epoch_after_fill';
            return;
          }

          if (revertedLockItems.length > 0) {
            this.onNotice?.(
              'warning',
              `已阻止 ${revertedLockItems.length} 处对锁定项的自动修改。`,
              '锁定保护',
            );
          }

          if (fillOk) {
            this.lastFilledFloorIndex = floorIndex;
            this.lastAutoFillEchoFingerprint = recentEchoFingerprint;
            for (const sheetKey of decision.eligibleSheetKeys) {
              this.sheetLastTrackedAiFloor.set(sheetKey, totalAiFloorCount);
            }
          }
          extraMeta['fillOk'] = fillOk;
          this.onFillRunEnded?.();

          const updatedCatalog = this.table.getCatalog();
          const isolationKey = this.settings.getActiveIsolationCode();
          const activeChatId = this.host.getChatId();

          if (updatedCatalog) {
            const targetBook = await this.resolveWorldbookAutoSyncTarget();
            if (targetBook && !this.disposed && this.epochGuard.isCurrent(capturedEpoch)) {
              const wbResult = await this.worldbook.syncCatalogToWorldbook(updatedCatalog, targetBook, {
                isolationKey,
              });
              extraMeta['worldbookSynced'] = wbResult.ok;
            }

            if (
              activeChatId
              && (this.settings.getSnapshot().globalMeta.summaryVectorIndexModeGlobal || this.vector.getConfig().enabled)
              && !this.disposed
              && this.epochGuard.isCurrent(capturedEpoch)
            ) {
              const vecResult = await this.vector.syncChronicleIndex({
                chatId: activeChatId,
                isolationKey,
                catalog: updatedCatalog,
                signal: controller.signal,
              });
              extraMeta['vectorSynced'] = vecResult.ok;
              if (vecResult.pausedByRecall) {
                extraMeta['vectorPausedByRecall'] = true;
              }
            }

            const tokenSavings = this.optimization.getTokenSavingsSettings();
            if (
              tokenSavings.enabled
              && tokenSavings.autoChronicle
              && !this.disposed
              && this.epochGuard.isCurrent(capturedEpoch)
            ) {
              void this.runBackgroundChronicleCompression(updatedCatalog, floorIndex, capturedEpoch);
            }
          }

          const retainLayers = readRetainRecentLayers(profile.sections);
          if (
            retainLayers > 0
            && hasPruneFrames(this.table)
            && !this.disposed
            && this.epochGuard.isCurrent(capturedEpoch)
          ) {
            try {
              await this.table.pruneFramesBeyondRetainLayers(retainLayers);
            } catch (error: unknown) {
              this.logger.warn(`[HostEventRouter] pruneFramesBeyondRetainLayers failed: ${errorMessage(error)}`);
            }
          }
        } finally {
          this.fillInFlight = false;
          if (this.activeFillAbort === controller) {
            this.activeFillAbort = null;
          }
          if (this.pendingFillRerun && !this.disposed && this.epochGuard.isCurrent(capturedEpoch)) {
            this.pendingFillRerun = false;
            void this.handleGenerationEnded();
          }
        }
      };

      // ── Decoupled 4-mode scheduling between optimization & auto-fill ──
      if (optSettings.parallelMode === true) {
        await Promise.all([runOptimization(), runAutoFill()]);
      } else if (optSettings.autoApply || optSettings.seamlessMode) {
        const replaced = await runOptimization();
        await runAutoFill(replaced ?? undefined);
      } else {
        await runOptimization();
        await runAutoFill();
      }
    } catch (error: unknown) {
      extraMeta['error'] = errorMessage(error);
      this.logger.error(`[HostEventRouter] handleGenerationEnded failed: ${errorMessage(error)}`);
    } finally {
      span.end(extraMeta);
    }
  }

  private async runBackgroundChronicleCompression(
    catalog: TableCatalog,
    floorIndex: number,
    capturedEpoch: EpochToken,
  ): Promise<void> {
    if (!hasBatchUpdateRows(this.table)) return;
    const chronicle = getSortedSheets(catalog).find(entry => isSummaryOrChronicleSheet(entry.sheet));
    if (!chronicle || !Array.isArray(chronicle.sheet.content) || chronicle.sheet.content.length <= 1) {
      return;
    }

    const headers = chronicle.sheet.content[0] ?? [];
    const candidates: { rowId: string; text: string; row: TableCellValue[] }[] = [];
    for (let r = 1; r < chronicle.sheet.content.length; r += 1) {
      const row = chronicle.sheet.content[r];
      if (!Array.isArray(row)) continue;
      const rowId = String(row[0] ?? '').trim();
      if (!rowId) continue;
      const text = row.slice(1).map(v => String(v ?? '').trim()).filter(Boolean).join('\n');
      if (!text) continue;
      if (this.lastCompressedRowHashes.get(rowId) === text) continue;
      candidates.push({ rowId, text, row: row.slice() });
    }
    if (candidates.length === 0) return;

    try {
      const res = await this.optimization.compressChronicleEntries({
        entries: candidates.map(c => ({ rowId: c.rowId, text: c.text })),
      });
      if (res.status !== 'ok' || res.outputs.length === 0) return;
      if (this.disposed || !this.epochGuard.isCurrent(capturedEpoch)) return;

      const textColIdx = headers.findIndex(h => /纪要|摘要|内容|summary|chronicle/i.test(String(h ?? '')));
      const targetCol = textColIdx >= 1 ? textColIdx : Math.min(1, Math.max(1, headers.length - 1));
      const updates: { rowId: string; values: TableCellValue[] }[] = [];
      for (const out of res.outputs) {
        if (!out.auditPassed) continue;
        const candidate = candidates.find(c => c.rowId === out.rowId);
        if (!candidate) continue;
        const nextRow = candidate.row.slice();
        nextRow[targetCol] = out.compressedText;
        updates.push({ rowId: out.rowId, values: nextRow });
        this.lastCompressedRowHashes.set(out.rowId, nextRow.slice(1).map(v => String(v ?? '').trim()).filter(Boolean).join('\n'));
      }
      if (updates.length > 0) {
        await this.table.batchUpdateRows(chronicle.sheetKey, updates, floorIndex);
        await this.refreshTargetWorldbook();
      }
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] Background chronicle compression failed: ${errorMessage(error)}`);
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
      this.sheetLastTrackedAiFloor.clear();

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

      if (!this.disposed && this.epochGuard.isCurrent(nextEpoch)) {
        await this.refreshTargetWorldbook();
      }
    } catch (error: unknown) {
      extraMeta['error'] = errorMessage(error);
      this.logger.error(`[HostEventRouter] handleChatMutated(${reason}) failed: ${errorMessage(error)}`);
    } finally {
      span.end(extraMeta);
    }
  }

  private async refreshTargetWorldbook(options?: { suppressInGreeting?: boolean }): Promise<void> {
    const targetBook = await this.resolveWorldbookAutoSyncTarget();
    if (!targetBook) return;
    const isolationKey = this.settings.getActiveIsolationCode();
    const catalog = this.table.getCatalog();
    if (!hasAnySheetRows(catalog)) {
      await this.worldbook.deleteAllGeneratedEntries(targetBook, isolationKey);
      return;
    }
    if (catalog) {
      await this.worldbook.syncCatalogToWorldbook(catalog, targetBook, {
        isolationKey,
        ...(options?.suppressInGreeting !== undefined ? { suppressInGreeting: options.suppressInGreeting } : {}),
      });
    }
  }

  private handleGenerationStarted(type?: unknown, options?: unknown, dryRun?: unknown): void {
    if (this.disposed) return;
    const isDryRun = isDryRunFlag(type, options, dryRun);
    const genType = extractGenerationType(type, options);

    if (this.activeGenerations.length >= MAX_ACTIVE_GENERATIONS) {
      this.activeGenerations.shift();
    }
    this.activeGenerations.push({
      type: genType,
      dryRun: isDryRun,
      startedAt: this.clock.now(),
    });

    if (!isDryRun) {
      this.wasStoppedByUser = false;
      if (genType === 'regenerate') {
        this.regenerateAwaitingDeletion = true;
      }
      this.continuationBridge?.onGenerationStarted({
        chatId: this.host.getChatId() ?? undefined,
        quietLike: isQuietLikeGeneration(type, options),
        dryRun: false,
      });
    }
  }

  private handleGenerationStopped(): void {
    if (this.disposed) return;
    const now = this.clock.now();
    const isSelfStop = this.selfHostStopAt > 0 && now - this.selfHostStopAt < SELF_HOST_STOP_WINDOW_MS;
    if (isSelfStop) {
      this.selfHostStopAt = 0;
      return;
    }

    this.wasStoppedByUser = true;
    this.completionCompat?.clearTurnInjections();
    this.plot.abortActiveRun();
    this.optimization.cancelContentOptimization?.('generation_stopped');
    this.abortActiveFill();
    void this.restoreActiveGreenlights();
    void this.continuationBridge?.onGenerationStopped({
      chatId: this.host.getChatId() ?? undefined,
    });
  }

  private async handleChatDeleted(deletedChatId?: string): Promise<void> {
    if (this.disposed || !deletedChatId) return;
    const span = this.tracer.startSpan('event.chat_deleted', { chatId: deletedChatId });
    try {
      const isolationKey = this.settings.getActiveIsolationCode();
      if (typeof this.vector.deleteScopeIndex === 'function') {
        await this.vector.deleteScopeIndex(deletedChatId, isolationKey);
      } else {
        this.vector.clearScopeCache(deletedChatId, isolationKey);
      }
      span.end({ ok: true, isolationKey });
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] deleteScopeIndex failed for "${deletedChatId}": ${errorMessage(error)}`);
      span.end({ ok: false, error: errorMessage(error) });
    }
  }

  private scheduleChatMutation(reason: 'deleted' | 'swiped' | 'edited'): void {
    if (this.disposed) return;
    // Sticky 'deleted' priority: never overwritten by subsequent 'swiped' or 'edited'.
    if (this.pendingMutationReason !== 'deleted') {
      this.pendingMutationReason = reason;
    }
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
    const rec = isRecord(raw) ? raw : {};
    if (rec['autoSync'] === false) return null;

    const rawTarget = typeof rec['targetBook'] === 'string'
      ? rec['targetBook']
      : (typeof rec['injectionTarget'] === 'string' ? rec['injectionTarget'] : 'character');

    if (typeof this.worldbook.resolveInjectionTarget === 'function') {
      return this.worldbook.resolveInjectionTarget(rawTarget);
    }

    const explicit = rawTarget.trim();
    if (explicit.length > 0 && explicit !== 'character') {
      return explicit;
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
