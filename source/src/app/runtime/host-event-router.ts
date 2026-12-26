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
import type {
  ISettingsDomain,
  ITableDomain,
  RevertedLockItem,
  TableSessionState,
  TableUpdateEvent,
} from '../../domain/contracts';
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
  TokenSavingsSettings,
  VectorSearchHit,
  VectorSearchResult,
  VectorSyncResult,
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
  type ManualOptimizationReviewDecision,
  type ManualOptimizationReviewEventContract,
  type ManualOptimizationReviewHandler,
  type UdbNoticeHandle,
  type UdbNoticeHandler,
  type UdbNoticeLevel,
  type UdbNoticeOptions,
} from '../contracts';
import {
  findChronicleCompressionColumnIndex,
  isChronicleCompressionSheet,
  selectChangedChronicleEntries,
  selectVerifiedCompressionOutputs,
  type ChronicleEntryInput,
} from '../../domain/optimization/token-savings';
import {
  decisionGateFailureDetail,
  isDecisionGateFailureOutcome,
  isDecisionGateQualitySkipOutcome,
} from '../../domain/optimization/decision-gate';
import { buildPersistedOptimizationExtra } from '../../domain/optimization/optimization-domain';
import {
  getLockScopeKey,
  resolveLockStateForSheet,
} from '../../domain/table/table-lock-manager';
import { encodeCatalogCompact } from '../../infra/persistence/codec';
import {
  UDB_V3_FORMAT_VERSION,
  UDB_V3_MESSAGE_FIELD,
  type UdbV3SnapshotFrame,
  type UdbV3VectorMirrorRef,
} from '../../infra/persistence/types';
import { filterRecentMessagesForContext } from '../../domain/plot/plot-task-scheduler';
import type { MvuAnalysisGate } from './mvu-analysis-gate';
import {
  DECISION_RECALL_PENDING_NOTICE,
  LOCAL_RECALL_PENDING_NOTICE,
  PLOT_PENDING_NOTICE,
  SUMMARY_RECALL_PENDING_NOTICE,
  beginPlotPendingDisguise,
  clearPlotDraft,
  restorePlotDraft,
  shouldBeginPlotPendingDisguise,
  type PendingDisguiseNotice,
  type PlotPendingDisguiseHandle,
} from './plot-pending-disguise';

export const DEFAULT_MATERIALIZATION_RETRIES = 3;
export const DEFAULT_MATERIALIZATION_RETRY_DELAY_MS = 100;
export const DEFAULT_MUTATION_DEBOUNCE_MS = 150;
export const DEFAULT_ENDED_DEBOUNCE_MS = 500;
export const USER_SEND_INTENT_TTL_MS = 12_000;
export const SELF_HOST_STOP_WINDOW_MS = 2_000;
export const MAX_ACTIVE_GENERATIONS = 32;
const RECENT_CONTEXT_FLOOR_LIMIT = 10;

const SUMMARY_RECALL_FAILED_STOP_NOTICE = '交火纪要召回失败，本次生成已停止。请检查向量服务后点击“重新生成”重试。';

export type RouterNoticeLevel = UdbNoticeLevel;
export type RouterNoticeHandler = UdbNoticeHandler;
export type ManualOptimizationReviewHandlerType = ManualOptimizationReviewHandler;
export type { ManualOptimizationReviewDecision };

export interface ManualOptimizationReviewEvent extends ManualOptimizationReviewEventContract {
  readonly floorIndex: number;
  readonly message: ChatMessageRecord & { mes: string };
  readonly recentContext: string;
  /** TB-07: 1-based loop currently awaiting confirmation (manual mode only). */
  readonly currentLoop?: number;
  /** TB-07: total configured loops in manual mode. */
  readonly totalLoops?: number;
  /** TB-07: alias of `totalLoops` (settings `loopCount`). */
  readonly loopCount?: number;
}

/** TB-05 payload handed to `onOptimizationApplied` after an auto-chain write-back. */
export interface OptimizationAppliedEvent {
  readonly floorIndex: number;
  readonly originalContent: string;
  readonly optimizedContent: string;
  readonly showDiff: boolean;
  readonly seamlessMode?: boolean;
  /** TB-05: patches actually applied (completion-toast count). */
  readonly improvementCount?: number;
  readonly appliedCount?: number;
  readonly loopCount?: number;
  /** TB-05: seamless-toast「查看对比」click asks the handler to present the review now. */
  readonly openReview?: boolean;
  /** Manual-confirm write-back: the per-loop diff was already shown, so the handler must not auto-present a second review. */
  readonly manualMode?: boolean;
}

export interface TurnPromptInjector {
  setTurnPromptInjection(text: string | null): void;
  setTurnBlockedWorldbookKeys(keys: ReadonlySet<string>): void | Promise<void>;
  clearTurnInjections(): void;
  /** Drops cached blocked-entry texts (chat switch / worldbook mutation). */
  invalidateBlockedWorldbookEntryTexts?: () => void;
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
  readonly onNotice?: RouterNoticeHandler;
  readonly onManualOptimizationReview?: ManualOptimizationReviewHandler;
  readonly onOptimizationApplied?: (event: OptimizationAppliedEvent) => void | Promise<void>;
  /** GENERATION_ENDED debounce (TT dispatches ENDED before STOPPED; default 500ms). */
  readonly endedDebounceMs?: number;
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
    readonly isolationKey?: string;
  }): Promise<{ readonly ok: boolean; readonly skippedReason?: string }>;
}

/** Search result extended with the domain's graceful-skip fields (PW-25/PW-26). */
interface VectorSearchExtendedResult extends VectorSearchResult {
  readonly skipped?: boolean;
  readonly skippedReason?: string;
}

/** Vector search with Wave-10 options the shared contract does not declare. */
interface VectorSearchWithW10Options {
  search(options: {
    readonly chatId: string;
    readonly isolationKey: string;
    readonly query: string;
    readonly topK?: number;
    readonly signal?: AbortSignal;
    readonly excludeRowKeys?: readonly string[];
    readonly vectorMirror?: UdbV3VectorMirrorRef | null;
  }): Promise<VectorSearchExtendedResult>;
}

/** Vector sync with the migrated-frame mirror recovery option (PW-24). */
interface VectorSyncWithW10Options {
  syncChronicleIndex(options: {
    readonly chatId: string;
    readonly isolationKey: string;
    readonly catalog: TableCatalog;
    readonly forceRebuild?: boolean;
    readonly signal?: AbortSignal;
    readonly vectorMirror?: UdbV3VectorMirrorRef | null;
  }): Promise<VectorSyncResult>;
}

/** Optimization result extended with Wave-11 applied-count / gate fields. */
interface OptimizationResultExtended {
  readonly status: string;
  readonly selectedContent?: string | null;
  readonly error?: string;
  readonly appliedCount?: number;
  readonly failedCount?: number;
  readonly noChange?: boolean;
  readonly candidates?: readonly { readonly appliedCount?: number }[];
  readonly gateOutcome?: {
    readonly shouldOptimize: boolean;
    readonly reason: string;
    readonly skipped: boolean;
    readonly durationMs: number;
  };
}

/** Domain recording surface used to dedup gate-skipped floors (TB-06). */
interface OptimizationDomainGateRecorder {
  recordAutoOptimizationProcessed?: (
    messageId: string,
    content: string,
    chatId?: string,
  ) => Promise<unknown> | unknown;
}

/** TB-05/TB-06 completion text: `正文优化完成，累计 N 处改进。` (+ loop note when >1). */
export function buildOptimizationCompletionText_ACU(improvementCount: number, loopCount?: number): string {
  const count = Number.isFinite(improvementCount) && improvementCount > 0 ? Math.floor(improvementCount) : 0;
  const loops = loopCount !== undefined && Number.isFinite(loopCount) && loopCount > 1 ? Math.floor(loopCount) : 0;
  return loops > 0
    ? `正文优化完成，共 ${loops} 轮优化，累计 ${count} 处改进。`
    : `正文优化完成，累计 ${count} 处改进。`;
}

/** Chat-wide vector deletion across all isolation slots (PR-13). */
interface VectorChatIndexDeleter {
  deleteChatIndexEverywhere(chatId: string, isolationKeys?: readonly string[]): Promise<boolean>;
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

interface WorldbookStoredSkillMetaReader {
  getStoredSkillMeta?: (bookName: string, uid: number | string) => unknown;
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
  readonly seq: number;
  readonly aiFloorCountAtStart?: number;
  readonly preAiSignature?: string | null;
}

interface ProcessedFloorRecord {
  contentHash: string;
  optimizationDone: boolean;
  fillDone: boolean;
}

interface AgentApprovalSnapshot {
  readonly chatId: string | null;
  readonly isolationKey: string;
  readonly userFloorKey: string;
  readonly selectedEntries: readonly CollectedWorldbookEntry[];
  readonly blockedKeys: ReadonlySet<string>;
  readonly promptBlock?: string;
}

interface PendingEndedState {
  readonly promise: Promise<void>;
  resolveWait: () => void;
  cancelled: boolean;
  readonly epoch: EpochToken;
  readonly generationSeq: number;
}

function hasRunFillBatch(table: ITableDomain): table is ITableDomain & FillBatchRunner {
  return typeof (table as Partial<FillBatchRunner>).runFillBatch === 'function';
}

function hasCrossfireWriter(vector: IVectorDomain): vector is IVectorDomain & VectorCrossfireWriter {
  return typeof (vector as Partial<VectorCrossfireWriter>).writeCrossfireSummaryIndexToWorldbook === 'function';
}

/**
 * Normalizes a deleted-chat identifier for vector GC (PR-13, baseline
 * `cleanChatName_ACU`): strips any path prefix and trailing `.jsonl`/`.json`.
 */
export function normalizeVectorDeletedChatKey(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const parts = raw.split(/[\\/]/);
  const base = parts[parts.length - 1] ?? '';
  return base.replace(/\.jsonl$/i, '').replace(/\.json$/i, '');
}

/** All known isolation keys for chat-deletion GC: active first, then the settings list and profile keys. */
function collectKnownIsolationKeys(snapshot: {
  readonly activeIsolationCode: string;
  readonly globalMeta: { readonly isolationCodeList?: readonly string[] };
  readonly profiles?: Readonly<Record<string, unknown>>;
}): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const add = (key: string | undefined): void => {
    const trimmed = String(key ?? '');
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      ordered.push(trimmed);
    }
  };
  add(snapshot.activeIsolationCode);
  for (const code of snapshot.globalMeta.isolationCodeList ?? []) add(code);
  for (const code of Object.keys(snapshot.profiles ?? {})) add(code);
  return ordered;
}

/** Validates an unknown frame payload as a `UdbV3VectorMirrorRef` (manifest path and/or pack refs). */
function readVectorMirrorRef(value: unknown): UdbV3VectorMirrorRef | null {
  if (!isRecord(value)) return null;
  const manifestPath = typeof value['manifestPath'] === 'string' ? value['manifestPath'] : undefined;
  const packRefsRaw = value['packRefs'];
  const packRefs: Array<{ packHash: string; path: string; chunkCount: number; byteLength: number }> = [];
  if (Array.isArray(packRefsRaw)) {
    for (const item of packRefsRaw) {
      if (!isRecord(item)) continue;
      const path = typeof item['path'] === 'string' ? item['path'] : '';
      const packHash = typeof item['packHash'] === 'string' ? item['packHash'] : '';
      if (!path || !packHash) continue;
      packRefs.push({
        packHash,
        path,
        chunkCount: typeof item['chunkCount'] === 'number' ? item['chunkCount'] : 0,
        byteLength: typeof item['byteLength'] === 'number' ? item['byteLength'] : 0,
      });
    }
  }
  if (!manifestPath && packRefs.length === 0) return null;
  return {
    sourceTableKey: typeof value['sourceTableKey'] === 'string' ? value['sourceTableKey'] : '',
    ...(typeof value['manifestHash'] === 'string' ? { manifestHash: value['manifestHash'] } : {}),
    ...(manifestPath ? { manifestPath } : {}),
    ...(typeof value['vectorRevision'] === 'string' ? { vectorRevision: value['vectorRevision'] } : {}),
    packRefs,
  };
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

/** Concrete table domain exposes fill-end notification outside the shared contract. */
interface TableFillRunEndedNotifier {
  onFillRunEnded(listener: () => void): () => void;
}

function hasOnFillRunEnded(table: ITableDomain): table is ITableDomain & TableFillRunEndedNotifier {
  return typeof (table as Partial<TableFillRunEndedNotifier>).onFillRunEnded === 'function';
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

export function buildWorldbookReadConfigFromSections(sections: Readonly<Record<string, unknown>>): WorldbookReadConfig {
  // The plot page persists its worldbook config UNDER `plotSettings`; top-level
  // keys are legacy fallbacks only. Mirrors the plot domain's shared resolver
  // (enabledEntries + excludeOutlineAndSummaryIndex included) so the host and
  // the domain can never drift apart.
  const plotSettings = isRecord(sections['plotSettings']) ? sections['plotSettings'] : null;
  const raw = plotSettings?.['plotWorldbookConfig']
    ?? sections['plotWorldbookConfig']
    ?? sections['worldbookConfig']
    ?? sections['worldbook']
    ?? sections['worldbookSettings'];
  const rec = isRecord(raw) ? raw : {};
  const sourceRaw = typeof rec['source'] === 'string' ? rec['source'] : 'character';
  const sourceMode: WorldbookReadConfig['sourceMode'] =
    sourceRaw === 'manual' ? 'manual' : (sourceRaw === 'chat' ? 'chat' : 'character');
  const manualBookNames: string[] = [];
  if (Array.isArray(rec['manualSelection'])) {
    for (const item of rec['manualSelection']) {
      if (typeof item === 'string' && item.trim().length > 0) {
        manualBookNames.push(item.trim());
      } else if (isRecord(item)) {
        const name = item['name'] ?? item['bookName'] ?? item['label'];
        if (typeof name === 'string' && name.trim().length > 0) manualBookNames.push(name.trim());
      }
    }
  }
  let enabledEntriesByBook: Record<string, readonly (number | string)[]> | undefined;
  if (isRecord(rec['enabledEntries'])) {
    const parsed: Record<string, readonly (number | string)[]> = {};
    for (const [bookName, list] of Object.entries(rec['enabledEntries'])) {
      if (Array.isArray(list)) {
        parsed[bookName] = list.filter((u): u is number | string => typeof u === 'number' || typeof u === 'string');
      }
    }
    enabledEntriesByBook = parsed;
  } else if (isRecord(rec['enabledEntriesByBook'])) {
    const parsed: Record<string, readonly (number | string)[]> = {};
    for (const [bookName, list] of Object.entries(rec['enabledEntriesByBook'])) {
      if (Array.isArray(list)) {
        parsed[bookName] = list.filter((u): u is number | string => typeof u === 'number' || typeof u === 'string');
      }
    }
    enabledEntriesByBook = parsed;
  }
  const maxTotalCharsRaw = rec['maxTotalChars'];
  const maxTotalChars = typeof maxTotalCharsRaw === 'number' && Number.isFinite(maxTotalCharsRaw) && maxTotalCharsRaw > 0
    ? Math.floor(maxTotalCharsRaw)
    : undefined;
  return {
    sourceMode,
    manualBookNames,
    includeConstantEntries: rec['includeConstantEntries'] !== false,
    includeKeywordEntries: rec['includeKeywordEntries'] !== false,
    excludeDatabaseGenerated: rec['excludeDatabaseGenerated'] !== false,
    excludeOutlineAndSummaryIndex: rec['excludeOutlineAndSummaryIndex'] !== false,
    ...(maxTotalChars !== undefined ? { maxTotalChars } : {}),
    ...(enabledEntriesByBook ? { enabledEntriesByBook } : {}),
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

function extractEditedMessageIndex(args: readonly unknown[]): number | undefined {
  for (const candidate of args) {
    const direct = extractMessageIndexArg(candidate);
    if (direct !== undefined) return direct;
    if (isRecord(candidate)) {
      for (const key of ['messageIndex', 'messageId', 'message_id', 'floorIndex', 'index', 'id']) {
        const value = candidate[key];
        const numeric = extractMessageIndexArg(value);
        if (numeric !== undefined) return numeric;
        if (typeof value === 'string' && value.trim().length > 0) {
          const parsed = Number(value);
          if (Number.isInteger(parsed) && parsed >= 0) return parsed;
        }
      }
    }
  }
  return undefined;
}

function isPresentStoredSkillMeta(value: unknown): boolean {
  return value !== null && value !== undefined && value !== false;
}

function lookupStoredSkillMetaFromSections(
  sections: Readonly<Record<string, unknown>>,
  entryBook: string,
  uid: number | string,
): unknown {
  const raw = sections['agentWorldbookSkillMetas'];
  const uidStr = String(uid);
  const bookTrimmed = entryBook.trim();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isRecord(item)) continue;
      if (String(item['uid'] ?? '') !== uidStr) continue;
      const itemBook = typeof item['bookName'] === 'string' ? item['bookName'].trim() : '';
      if (itemBook.length > 0 && itemBook !== entryBook && itemBook !== bookTrimmed) continue;
      return item['meta'] !== undefined ? item['meta'] : item;
    }
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  for (const key of [`${entryBook}\u0000${uidStr}`, `${entryBook}:${uidStr}`, `${entryBook}/${uidStr}`, uidStr]) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) return raw[key];
  }
  const byBook = raw[entryBook] ?? (bookTrimmed !== entryBook ? raw[bookTrimmed] : undefined);
  if (isRecord(byBook) && Object.prototype.hasOwnProperty.call(byBook, uidStr)) {
    return byBook[uidStr];
  }
  if (Array.isArray(byBook)) {
    for (const item of byBook) {
      if (!isRecord(item)) continue;
      if (String(item['uid'] ?? '') !== uidStr) continue;
      return item['meta'] !== undefined ? item['meta'] : item;
    }
  }
  const byUid = raw[uidStr];
  if (isRecord(byUid)) {
    if (Object.prototype.hasOwnProperty.call(byUid, entryBook)) return byUid[entryBook];
    if (Object.prototype.hasOwnProperty.call(byUid, bookTrimmed)) return byUid[bookTrimmed];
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

function hashContent(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  }
  return `${text.length}:${hash.toString(36)}`;
}

function buildAiFloorSignature(floorIndex: number, text: string): string {
  return `${floorIndex}:${hashContent(text)}`;
}

/** Last N AI-floor texts only (user/system/tool floors never consume a slot). */
function collectRecentAiMessages(
  chat: readonly ChatMessageRecord[],
  limit: number = RECENT_CONTEXT_FLOOR_LIMIT,
): string[] {
  const out: string[] = [];
  for (let i = chat.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const msg = chat[i];
    if (msg && isAiFloor(msg) && typeof msg.mes === 'string' && msg.mes.trim().length > 0) {
      out.unshift(msg.mes);
    }
  }
  return out;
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

/**
 * Clean text of a prior user floor for agent/vector reuse on regenerate/swipe:
 * unwraps the standalone-recall `<本轮用户输入>` wrapper (the previous turn's
 * embedded `formattedBlock` must not change the approval key), otherwise cuts
 * the text at the embedded recall directive/recall block when present.
 */
function extractCleanUserFloorText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const wrapper = /<本轮用户输入>\s*([\s\S]*?)\s*<\/本轮用户输入>/.exec(raw);
  if (wrapper && typeof wrapper[1] === 'string' && wrapper[1].trim().length > 0) {
    return wrapper[1].trim();
  }
  let text = raw;
  const directiveAt = text.indexOf('\n\n以下编码是与本轮剧情相关的既定事实记忆');
  if (directiveAt > 0) text = text.slice(0, directiveAt);
  const recallBlockAt = text.search(/\n[\s\S]*?<recall(?:\s[^>]*)?>[\s\S]*?<\/recall\s*>/i);
  // Only cut a trailing recall block (embedded by a previous turn), never a
  // user message that merely mentions one mid-text followed by more prose:
  // the cut is safe either way for an approval-key/query purpose.
  if (recallBlockAt > 0) text = text.slice(0, recallBlockAt);
  return text.trim();
}

/** Most recent user floor's clean text (walking backwards), or '' when none. */
function findMostRecentUserFloorText(chat: readonly ChatMessageRecord[]): string {
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    const msg = chat[i];
    if (!msg || msg.is_user !== true) continue;
    const clean = extractCleanUserFloorText(msg.mes);
    if (clean.length > 0) return clean;
  }
  return '';
}

interface ChronicleCompressionSheetData {
  readonly sheetKey: string;
  readonly targetCol: number;
  readonly entries: ChronicleEntryInput[];
  readonly rowByRowId: ReadonlyMap<string, TableCellValue[]>;
}

/**
 * Extracts chronicle-compression candidates from ONE catalog snapshot: only
 * the target chronicle body column (per `token-savings` alias rules) of the
 * compression sheet (`总体大纲` excluded). Returns null when there is no such
 * sheet/column — callers must skip instead of guessing/concatenating columns.
 */
function extractChronicleCompressionData(
  catalog: TableCatalog | null | undefined,
): ChronicleCompressionSheetData | null {
  if (!catalog) return null;
  const chronicle = getSortedSheets(catalog).find(entry =>
    isChronicleCompressionSheet(entry.sheet.name, entry.sheetKey));
  if (!chronicle || !Array.isArray(chronicle.sheet.content) || chronicle.sheet.content.length <= 1) {
    return null;
  }
  const headers = chronicle.sheet.content[0] ?? [];
  const targetCol = findChronicleCompressionColumnIndex(headers, chronicle.sheet.name);
  if (targetCol < 1) return null;
  const entries: ChronicleEntryInput[] = [];
  const rowByRowId = new Map<string, TableCellValue[]>();
  for (let r = 1; r < chronicle.sheet.content.length; r += 1) {
    const row = chronicle.sheet.content[r];
    if (!Array.isArray(row)) continue;
    const rowId = String(row[0] ?? '').trim();
    if (!rowId) continue;
    const text = String(row[targetCol] ?? '').trim();
    if (!text) continue;
    entries.push({ rowId, text });
    rowByRowId.set(rowId, row.slice());
  }
  return { sheetKey: chronicle.sheetKey, targetCol, entries, rowByRowId };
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
  private onNotice: HostEventRouterOptions['onNotice'];
  private onManualOptimizationReview: HostEventRouterOptions['onManualOptimizationReview'];
  private onOptimizationApplied: HostEventRouterOptions['onOptimizationApplied'];
  private readonly onBeforeGenerationInitCheck: HostEventRouterOptions['onBeforeGenerationInitCheck'];
  private readonly getDocument: (() => Document | null) | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly materializationRetries: number;
  private readonly materializationRetryDelayMs: number;
  private readonly endedDebounceMs: number;
  private readonly timerAdapter: TimerAdapter | undefined;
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
  private userSendIntentConsumed = false;
  private lastAutoFillEchoFingerprint: string | null = null;
  private lastFilledFloorIndex = -1;
  private readonly sheetLastTrackedAiFloor = new Map<string, number>();
  private fillInFlight = false;
  private pendingFillRerun = false;
  private pendingMutationReason: 'deleted' | 'swiped' | 'edited' | null = null;
  private readonly lastCompressedRowHashes = new Map<string, string>();
  private chronicleShadow: {
    readonly chatId: string | null;
    readonly isolationKey: string;
    readonly entries: ChronicleEntryInput[];
  } | null = null;
  private readonly processedFloors = new Map<string, ProcessedFloorRecord>();
  private lastAiFloorSignature: string | null = null;
  private activeEndedSignature: string | null = null;
  private chatChangedInFlight: Promise<void> | null = null;
  private pendingChatChanged: {
    chatId: string | undefined;
    mode: 'load' | 'sync-loaded';
    promise: Promise<void>;
    resolve: () => void;
  } | null = null;
  private generationSeqCounter = 0;
  private foregroundGenerationSeq = 0;
  private ambiguousEndedQuarantineUntil = 0;
  private pendingEnded: PendingEndedState | null = null;
  private activePreGenAbort: AbortController | null = null;
  private planningInFlight = false;
  private activeCompressionAbort: AbortController | null = null;
  private activeFillFloorIndex: number | null = null;
  private activeCompressionFloorIndex: number | null = null;
  private pendingEditedIndex: number | undefined = undefined;
  private pendingDeferredEditedReload = false;
  private pendingDeferredEditedIndex: number | undefined = undefined;
  private lastAgentApprovals: AgentApprovalSnapshot | null = null;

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
    this.onOptimizationApplied = options.onOptimizationApplied;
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
    this.endedDebounceMs = Math.max(
      0,
      Math.floor(options.endedDebounceMs ?? DEFAULT_ENDED_DEBOUNCE_MS),
    );
    this.timerAdapter = options.timer;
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
        const editedIndex = this.pendingEditedIndex;
        this.pendingMutationReason = null;
        this.pendingEditedIndex = undefined;
        return this.handleChatMutated(reason, editedIndex);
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

  /** Late-bound notice handler (Wave-4 UI/toast attaches here without reconstructing the router). */
  setNoticeHandler(handler: RouterNoticeHandler | null | undefined): void {
    this.onNotice = handler ?? undefined;
  }

  registerNoticeHandler(handler: RouterNoticeHandler | null | undefined): void {
    this.setNoticeHandler(handler);
  }

  /** Late-bound manual optimization review handler (confirm-diff UI). */
  setManualOptimizationReviewHandler(handler: ManualOptimizationReviewHandler | null | undefined): void {
    this.onManualOptimizationReview = handler ?? undefined;
  }

  registerManualOptimizationReviewHandler(handler: ManualOptimizationReviewHandler | null | undefined): void {
    this.setManualOptimizationReviewHandler(handler);
  }

  setOptimizationAppliedHandler(
    handler: HostEventRouterOptions['onOptimizationApplied'] | null | undefined,
  ): void {
    this.onOptimizationApplied = handler ?? undefined;
  }

  /** Drops the bootstrap blocked-entry-text cache (chat switch / worldbook write). */
  private invalidateBlockedWorldbookEntryTexts(): void {
    try {
      this.completionCompat?.invalidateBlockedWorldbookEntryTexts?.();
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] Blocked entry-text invalidation failed: ${errorMessage(error)}`);
    }
  }

  private notify(
    level: RouterNoticeLevel,
    message: string,
    title: string,
    options?: UdbNoticeOptions,
  ): UdbNoticeHandle | undefined {
    try {
      const handle = options !== undefined
        ? this.onNotice?.(level, message, title, options)
        : this.onNotice?.(level, message, title);
      return handle && typeof handle.dismiss === 'function' ? handle : undefined;
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] onNotice handler failed: ${errorMessage(error)}`);
      return undefined;
    }
  }

  private processedFloorKey(chatId: string | null, isolationKey: string, floorIndex: number): string {
    return `${chatId ?? ''}\u0000${isolationKey}\u0000${floorIndex}`;
  }

  /** Key of the latest AI floor in the current chat (MVU rerun wiring). */
  getLatestFloorKey(): string | null {
    try {
      const chat = this.host.getChat();
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        const msg = chat[i];
        if (msg && isAiFloor(msg)) {
          return this.processedFloorKey(this.host.getChatId(), this.settings.getActiveIsolationCode(), i);
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  hasProcessedFloor(floorKey: string, includeOptimization: boolean): boolean {
    const rec = this.processedFloors.get(floorKey);
    if (!rec) return false;
    return includeOptimization ? (rec.optimizationDone || rec.fillDone) : rec.fillDone;
  }

  clearProcessedFloor(floorKey: string, includeOptimization: boolean): void {
    const rec = this.processedFloors.get(floorKey);
    if (!rec) return;
    if (includeOptimization) {
      rec.optimizationDone = false;
    }
    rec.fillDone = false;
    if (!rec.optimizationDone && !rec.fillDone) {
      this.processedFloors.delete(floorKey);
    }
  }

  /**
   * MVU late-analysis rerun entry: re-runs the ended chain without consuming a
   * generation pairing. PR-17 (master `mvu-analysis-gate` W5): when the
   * "ignore MVU update" setting is on, the rerun is fill-only — optimization
   * already ran before MVU parsing and must never rewrite prose a second
   * time. An explicit `fillOnly: true` from the gate is honoured the same
   * way regardless of the current setting (defense in depth).
   */
  async rerunProcessedFloor(options?: { readonly fillOnly?: boolean }): Promise<void> {
    if (this.disposed) return;
    if (this.pendingEnded) {
      await this.pendingEnded.promise;
      return;
    }
    const ignoreMvuUpdate = this.optimization.getOptimizationSettings().ignoreMvuUpdate === true;
    const fillOnly = options?.fillOnly === true || ignoreMvuUpdate;
    await this.executeGenerationEnded({
      capturedEpoch: this.epochGuard.current(),
      capturedChatId: this.host.getChatId(),
      capturedIsolation: this.settings.getActiveIsolationCode(),
      paired: undefined,
      extractedType: null,
      isRerun: true,
      fillOnly,
      generationSeq: this.foregroundGenerationSeq,
    });
  }

  private isRecentUserSendIntent(): boolean {
    if (this.userSendIntentConsumed) return false;
    if (this.lastUserSendAt <= 0) return false;
    return this.clock.now() - this.lastUserSendAt <= USER_SEND_INTENT_TTL_MS;
  }

  private hasUserSendEvidence(): boolean {
    return this.lastUserSendAt > 0 || this.lastUserMessageIndex >= 0;
  }

  private waitEndedDebounce(state: PendingEndedState): Promise<void> {
    if (this.endedDebounceMs <= 0) return Promise.resolve();
    const ms = this.endedDebounceMs;
    return new Promise<void>(resolve => {
      let settled = false;
      let platformHandle: unknown;
      let hasPlatformHandle = false;
      let adapterHandle: unknown;
      let hasAdapterHandle = false;
      const clearHandles = (): void => {
        if (hasPlatformHandle) {
          try {
            globalThis.clearTimeout(platformHandle as ReturnType<typeof setTimeout>);
          } catch {
            // Already-fired handles are harmless to clear again.
          }
          hasPlatformHandle = false;
        }
        if (hasAdapterHandle && this.timerAdapter) {
          try {
            this.timerAdapter.clearTimeout(adapterHandle);
          } catch {
            // Adapter clear failures must never block settling the wait.
          }
          hasAdapterHandle = false;
        }
      };
      const finish = (): void => {
        if (settled) return;
        settled = true;
        // Cancel the losing timer (early cancel via resolveWait included) so
        // no stale handles leak into the next generation's debounce window.
        clearHandles();
        resolve();
      };
      state.resolveWait = finish;
      // Race the platform timer and the injected timer adapter (both ~ms in
      // production). Deliberately NOT the injected `sleep`: that hook is the
      // materialization-retry delay, and conflating the two would corrupt
      // retry budgeting/counting for callers that observe it.
      try {
        platformHandle = globalThis.setTimeout(finish, ms);
        hasPlatformHandle = true;
      } catch {
        finish();
      }
      if (this.timerAdapter && !settled) {
        try {
          adapterHandle = this.timerAdapter.setTimeout(finish, ms);
          hasAdapterHandle = true;
        } catch {
          // Platform timer path still settles the wait.
        }
      }
    });
  }

  private cancelPendingEnded(): void {
    const pending = this.pendingEnded;
    if (pending) {
      pending.cancelled = true;
      pending.resolveWait();
    }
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

    const onSendPointer = (event: Event): void => {
      if (isRecordWithId(event.target, 'send_but')) {
        this.lastUserSendAt = this.clock.now();
        this.userSendIntentConsumed = false;
      }
    };
    const onKeydown = (event: Event): void => {
      const ke = event as KeyboardEvent;
      if (ke.isComposing || ke.keyCode === 229 || ke.shiftKey) return;
      const key = ke.key || ke.code;
      if (key !== 'Enter' && key !== 'NumpadEnter') return;
      if (isRecordWithId(event.target, 'send_textarea')) {
        this.lastUserSendAt = this.clock.now();
        this.userSendIntentConsumed = false;
      }
    };

    const pointerEvents = ['click', 'pointerup', 'touchend'] as const;
    for (const eventType of pointerEvents) {
      doc.addEventListener(eventType, onSendPointer, true);
    }
    doc.addEventListener('keydown', onKeydown, true);
    this.unsubscribers.push(() => {
      for (const eventType of pointerEvents) {
        doc.removeEventListener(eventType, onSendPointer, true);
      }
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
    // TB-01: manual fill / catch-up run outside runAutoFill, so post-fill
    // chronicle compression must hook the table domain's fill-end signal.
    // stop()/dispose() release it through the shared unsubscribers list.
    if (hasOnFillRunEnded(this.table)) {
      try {
        this.unsubscribers.push(
          this.table.onFillRunEnded(() => {
            this.handleExternalFillRunEnded();
          }),
        );
      } catch (error: unknown) {
        this.logger.warn(`[HostEventRouter] onFillRunEnded subscribe failed: ${errorMessage(error)}`);
      }
    }
    this.seedChronicleShadow();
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
      this.cancelPendingEnded();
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
    subscribe('MESSAGE_EDITED', (...args) => {
      const editedIndex = extractEditedMessageIndex(args);
      this.scheduleChatMutation('edited', editedIndex);
    });
  }

  stop(): void {
    if (!this.running && this.unsubscribers.length === 0) return;
    this.running = false;
    this.mutationScheduler.cancel();
    this.pendingMutationReason = null;
    this.pendingEditedIndex = undefined;
    this.pendingDeferredEditedReload = false;
    this.pendingDeferredEditedIndex = undefined;
    this.cancelPendingEnded();
    this.activePreGenAbort?.abort();
    this.activePreGenAbort = null;
    this.activeCompressionAbort?.abort();
    this.activeCompressionAbort = null;
    this.activeCompressionFloorIndex = null;
    this.abortActiveFill();
    this.activeFillFloorIndex = null;
    try {
      if (typeof this.mvuGate?.dispose === 'function') {
        this.mvuGate.dispose();
      }
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] MvuAnalysisGate.dispose failed: ${errorMessage(error)}`);
    }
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
    return this.enqueueChatChanged(chatId, 'load');
  }

  /**
   * Initial-sync entry used by bootstrap after `runtime.start()` already
   * loaded the active chat session: performs every chat-change side effect
   * (draft restore, optimization seeding, worldbook refresh, table-updated
   * notification) but skips `loadChatSession()` when the table session is
   * already ready for this chat — the startup double-load (PR-04). When the
   * session is not ready (or is for another chat) it loads normally.
   */
  async syncInitialChatSession(chatId?: string): Promise<void> {
    return this.enqueueChatChanged(chatId, 'sync-loaded');
  }

  /**
   * Serializes chat-change handling (master init-chain parity): a
   * CHAT_CHANGED arriving while one is in flight is coalesced to the latest
   * request and rerun once after the current run settles, instead of
   * racing `loadChatSession()` epoch assertions against bootstrap.
   */
  private async enqueueChatChanged(
    chatId: string | undefined,
    mode: 'load' | 'sync-loaded',
  ): Promise<void> {
    if (this.disposed) return;
    if (this.chatChangedInFlight) {
      if (!this.pendingChatChanged) {
        let resolveFn: () => void = () => undefined;
        const promise = new Promise<void>(resolve => {
          resolveFn = resolve;
        });
        this.pendingChatChanged = { chatId, mode, promise, resolve: resolveFn };
      } else {
        // Latest request wins; earlier coalesced awaiters resolve with it.
        this.pendingChatChanged.chatId = chatId;
        this.pendingChatChanged.mode = mode;
      }
      return this.pendingChatChanged.promise;
    }
    const runPromise = this.runChatChanged(chatId, mode);
    this.chatChangedInFlight = runPromise;
    try {
      await runPromise;
    } finally {
      this.chatChangedInFlight = null;
      const pending = this.pendingChatChanged;
      this.pendingChatChanged = null;
      if (pending && !this.disposed) {
        void this.enqueueChatChanged(pending.chatId, pending.mode).then(pending.resolve, pending.resolve);
      } else if (pending) {
        pending.resolve();
      }
    }
  }

  private async runChatChanged(chatId: string | undefined, mode: 'load' | 'sync-loaded'): Promise<void> {
    if (this.disposed) return;
    const resolvedChatId = chatId ?? this.host.getChatId();
    const span = this.tracer.startSpan('event.chat_changed', {
      chatId: resolvedChatId,
    });
    const extraMeta: Record<string, unknown> = {};

    try {
      this.cancelPendingEnded();
      this.activePreGenAbort?.abort();
      this.activePreGenAbort = null;
      this.activeCompressionAbort?.abort();
      this.activeCompressionAbort = null;
      this.plot.abortActiveRun();
      this.optimization.stopAutoCompression();
      this.optimization.cancelContentOptimization?.('chat_changed');
      this.abortActiveFill();
      await this.restoreActiveGreenlights();

      const nextEpoch = this.epochGuard.advance();
      extraMeta['epoch'] = nextEpoch;

      this.mutationScheduler.cancel();
      this.pendingMutationReason = null;
      this.pendingEditedIndex = undefined;
      this.pendingDeferredEditedReload = false;
      this.pendingDeferredEditedIndex = undefined;
      this.activeFillFloorIndex = null;
      this.activeCompressionFloorIndex = null;

      this.activeGenerations.length = 0;
      this.wasStoppedByUser = false;
      this.stoppedSendRetry = false;
      this.regenerateAwaitingDeletion = false;
      this.lastAutoFillEchoFingerprint = null;
      this.lastFilledFloorIndex = -1;
      this.sheetLastTrackedAiFloor.clear();
      this.lastCompressedRowHashes.clear();
      this.pendingFillRerun = false;
      this.lastUserSendAt = 0;
      this.lastUserMessageIndex = -1;
      this.userSendIntentConsumed = false;
      this.selfHostStopAt = 0;
      this.processedFloors.clear();
      this.lastAiFloorSignature = null;
      this.activeEndedSignature = null;
      this.lastAgentApprovals = null;
      this.ambiguousEndedQuarantineUntil = 0;

      this.mvuGate?.resetChat(resolvedChatId);
      this.continuationBridge?.invalidateChat(resolvedChatId ?? undefined);
      // Seed the optimization domain's chat scope so its original-text cache
      // keys (`chatId::floorIndex`) line up with per-request chatIds.
      const optimizationWithChat = this.optimization as IOptimizationDomain & {
        handleChatChanged?: (chatId: string | null | undefined) => void;
      };
      optimizationWithChat.handleChatChanged?.(resolvedChatId);
      this.invalidateBlockedWorldbookEntryTexts();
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
      let sessionState: TableSessionState;
      try {
        // PR-04 initial-sync dedupe: bootstrap already loaded this exact
        // chat (`sync-loaded` mode) — reuse the ready session instead of
        // loading it a second time. Any mismatch falls through to a load.
        let reusableSession: TableSessionState | null = null;
        if (mode === 'sync-loaded') {
          try {
            const existing = this.table.getSessionState();
            const normalize = (value: string | null | undefined): string =>
              typeof value === 'string' ? value.replace(/\.jsonl$/i, '').trim() : '';
            if (
              existing.ready
              && (resolvedChatId === null
                || resolvedChatId === undefined
                || normalize(existing.chatId) === normalize(resolvedChatId))
            ) {
              reusableSession = existing;
            }
          } catch {
            reusableSession = null;
          }
        }
        if (reusableSession) {
          sessionState = reusableSession;
          loadSpan.end({ ok: true, ready: sessionState.ready, origin: sessionState.origin, skippedLoad: true });
        } else {
          sessionState = await this.table.loadChatSession();
          loadSpan.end({ ok: true, ready: sessionState.ready, origin: sessionState.origin });
        }
        extraMeta['ready'] = sessionState.ready;
        extraMeta['origin'] = sessionState.origin;
        extraMeta['skippedLoad'] = reusableSession !== null;
      } catch (error: unknown) {
        loadSpan.end({ ok: false, error: errorMessage(error) });
        throw error;
      }
      this.seedChronicleShadow();
      // PR-16/PR-38: notify table subscribers only AFTER the new chat's
      // session is loaded, so open panels and external
      // `registerTableUpdateCallback` consumers see the new catalog
      // instead of the previous chat's stale/empty data.
      this.notifyTableUpdatedAfterChatLoad(resolvedChatId, sessionState, nextEpoch);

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
   * Emits a system `tableUpdated` event through the table domain after a
   * chat session load. `ITableDomain` exposes only listener registration,
   * so the domain's emitter is reached through its structural notifier
   * surface (`notifyTableUpdated` / `emitTableUpdated` / `notifyTableUpdate`)
   * when present; lightweight fakes without one are a no-op. Never throws
   * into the chat-change chain.
   */
  private notifyTableUpdatedAfterChatLoad(
    resolvedChatId: string | null,
    sessionState: TableSessionState,
    epoch: EpochToken,
  ): void {
    if (this.disposed) return;
    try {
      const catalog = sessionState.catalog ?? this.table.getCatalog();
      const event: TableUpdateEvent = {
        chatId: resolvedChatId ?? sessionState.chatId ?? this.host.getChatId(),
        isolationKey: this.settings.getActiveIsolationCode(),
        epoch,
        persisted: false,
        source: 'system',
        changedSheetKeys: [],
        catalog: catalog ?? {
          mate: {
            type: 'chatSheets',
            version: 1,
            updateConfigUiSentinel: -1,
            globalInjectionConfig: {
              readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
              wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
            },
          },
        },
      };
      const notifier = this.table as unknown as Record<string, unknown>;
      for (const name of ['notifyTableUpdated', 'emitTableUpdated', 'notifyTableUpdate']) {
        const candidate: unknown = notifier[name];
        if (typeof candidate === 'function') {
          (candidate as (evt: TableUpdateEvent) => void).call(this.table, event);
          return;
        }
      }
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] tableUpdated notification after chat load failed: ${errorMessage(error)}`);
    }
  }

  /**
   * `MESSAGE_SENT` ONLY records user send timestamp and message index.
   * Pre-generation planning/recall runs exclusively inside `GENERATION_AFTER_COMMANDS`.
   */
  async handleMessageSent(messageIndex?: number): Promise<void> {
    if (this.disposed) return;
    this.lastUserSendAt = this.clock.now();
    this.userSendIntentConsumed = false;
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
    if (paramsRec && paramsRec['agentResume'] === true) return;

    const genType = extractGenerationType(type, params);
    // PR-18 (master `state-manager`): an `automatic_trigger` generation
    // (host/plugin-initiated, e.g. plot-driven auto-send) never runs the
    // crossfire vector recall — in neither its param-flag nor type form.
    const isAutomaticTrigger = genType === 'automatic_trigger'
      || (paramsRec !== null && paramsRec['automatic_trigger'] === true);

    const retryOfStoppedSend = this.isRetryOfStoppedSend(genType);
    // Every non-dry-run/non-quiet/non-automatic foreground generation consumes a
    // pending stopped-send retry marker (including swipe/impersonate/agent-resume),
    // so a later plain regenerate is never misread as that retry.
    if (!isAutomaticTrigger) {
      this.clearStoppedSendRetry();
    }
    if (genType === 'impersonate' || genType === 'agent_resume' || genType === 'quiet') {
      return;
    }

    // Re-entrancy: never run two pre-generation pipelines concurrently.
    if (this.planningInFlight) return;
    const isReuseType = genType === 'regenerate' || genType === 'swipe' || genType === 'continue' || isAutomaticTrigger;

    const capturedEpoch = this.epochGuard.current();
    const capturedChatId = this.host.getChatId();
    const capturedIsolation = this.settings.getActiveIsolationCode();
    const preGenAbort = new AbortController();
    this.activePreGenAbort?.abort();
    this.activePreGenAbort = preGenAbort;
    const isScopeActive = (): boolean =>
      !this.disposed
      && !preGenAbort.signal.aborted
      && this.epochGuard.isCurrent(capturedEpoch)
      && this.host.getChatId() === capturedChatId
      && this.settings.getActiveIsolationCode() === capturedIsolation;

    const span = this.tracer.startSpan('event.generation_after_commands', { genType });
    const extraMeta: Record<string, unknown> = { epoch: capturedEpoch, genType, isReuseType, retryOfStoppedSend };

    let disguise: PlotPendingDisguiseHandle | null = null;
    const pendingTextInBox = this.host.getSendTextareaValue?.() ?? '';
    let textForHost = pendingTextInBox;
    this.planningInFlight = true;
    // PR-20: hoisted out of the try block so the catch path can still apply
    // an already-computed Strategy 2 writeback when Step 3 (Agent control)
    // throws an unexpected non-abort error — the planning result must not
    // be silently lost to the outer catch.
    let pendingStrategy2Writeback: string | null = null;
    const applyPendingStrategy2Writeback = (): void => {
      if (pendingStrategy2Writeback === null) return;
      if (!isScopeActive() || this.wasStoppedByUser) {
        textForHost = pendingTextInBox;
        return;
      }
      textForHost = pendingStrategy2Writeback;
      if (!disguise) {
        this.host.setSendTextareaValue?.(pendingStrategy2Writeback);
      }
      if (paramsRec) {
        paramsRec['prompt'] = pendingStrategy2Writeback;
      }
    };

    // Scope-loss during pre-send must stop the host generation (never silently
    // return and let the host send stale input into the new chat).
    const abortSendForLostScope = (): void => {
      if (this.disposed) return;
      if (this.wasStoppedByUser || preGenAbort.signal.aborted) {
        this.notify('warning', '本次生成已停止，输入已保留，可重新发送。', '生成已停止');
        return;
      }
      this.stopHostGenerationInternally();
      this.markStoppedSendForRetry();
      this.notify(
        'error',
        '召回期间聊天已切换或重载，本次生成已停止。请重新发送。',
        '发送已停止',
      );
    };

    try {
      if (this.onBeforeGenerationInitCheck) {
        await this.onBeforeGenerationInitCheck({ generationType: genType, chatId: capturedChatId });
        if (!isScopeActive()) {
          abortSendForLostScope();
          return;
        }
      }

      const snapshot = this.settings.getSnapshot();
      const sections = this.settings.getActiveProfile().sections;
      const plotSection = isRecord(sections['plotSettings']) ? sections['plotSettings'] : null;
      const pendingDisguiseEnabled = plotSection?.['pendingDisguiseEnabled'] === true;

      const flightActive = isFlightModeActive(this.table);
      // Fresh user-send gating: regenerate/swipe/continue (and automatic triggers)
      // reuse prior approvals instead of re-running recall/planning; a stale
      // recorded send intent (evidence exists but older than the TTL, or already
      // consumed) likewise blocks planning/vector. Hosts that never recorded a
      // send intent keep the legacy direct-call behaviour.
      const freshUserSend = retryOfStoppedSend || this.isRecentUserSendIntent();
      // Regenerate/swipe never go stale on a consumed/expired send intent:
      // crossfire vector recall must still run for the prior user floor.
      const isRegenerateOrSwipe = genType === 'regenerate' || genType === 'swipe';
      const staleRecordedSend = !retryOfStoppedSend
        && !isRegenerateOrSwipe
        && this.hasUserSendEvidence()
        && !freshUserSend;
      const planningAllowed = !isReuseType || retryOfStoppedSend;
      // PR-18: automatic triggers reuse prior context and must skip the
      // vector crossfire recall entirely (a vector failure must never stop
      // an automatic generation either).
      const vectorAllowed = !isAutomaticTrigger
        && !staleRecordedSend
        && (genType !== 'continue' || retryOfStoppedSend);
      const shouldRunVector = !flightActive
        && vectorAllowed
        && snapshot.globalMeta.summaryVectorIndexModeGlobal === true
        && !this.recall.shouldPauseVectorAutoRecall();

      const standaloneActive = !flightActive && planningAllowed && !staleRecordedSend && this.recall.isStandaloneActive();
      const plotEnabled = !flightActive
        && planningAllowed
        && !staleRecordedSend
        && snapshot.globalMeta.plotEnabledGlobal === true
        && (plotSection === null || plotSection['enabled'] !== false);
      const shouldRunPlanning = standaloneActive || plotEnabled;
      const shouldRunAgent = this.worldbook.getAgentControlMode() === 'agent';

      if (!shouldRunVector && !shouldRunPlanning && !shouldRunAgent) {
        extraMeta['mode'] = flightActive ? 'flight_mode_skip' : 'noop';
        return;
      }
      if (staleRecordedSend) {
        extraMeta['freshSendSkipped'] = 'stale_or_consumed_user_send_intent';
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
          : String(
            pendingTextInBox
            || (isRegenerateOrSwipe && !pendingTextInBox.trim()
              ? findMostRecentUserFloorText(chatAtStart)
              : '')
            || promptFallbackText,
          );

        beginDisguiseIfAllowed(SUMMARY_RECALL_PENDING_NOTICE, pendingTextInBox);

        const chronicleRowCount = countChronicleRows(this.table.getCatalog());
        const minRows = this.vector.getConfig().summaryIndexKeywordMinRows;
        if (!capturedChatId) {
          extraMeta['vectorSkipped'] = 'missing_chat_id';
        } else if (
          chronicleRowCount !== undefined
          && typeof minRows === 'number'
          && minRows > 0
          && chronicleRowCount < minRows
        ) {
          // Below the configured minimum: skip embedding entirely (never stop the send).
          extraMeta['vectorSkipped'] = 'below_min_rows';
        } else {
          try {
            // PW-27: recent fixed rows are computed BEFORE the search and
            // excluded from ranking, so they never consume TopK scopes or
            // rerank slots (baseline runtime parity).
            const catalogForVector = this.table.getCatalog();
            const recentFixedCount = this.vector.getConfig().recentFixedInjectCount ?? 0;
            const recentFixedRows = extractRecentFixedChronicleRows(catalogForVector, recentFixedCount);
            const excludeRowKeys = recentFixedRows.map(row => row.rowKey);
            const vectorMirror = this.findLatestVectorMirrorRef(capturedIsolation);
            const vecResult = await (this.vector as IVectorDomain & VectorSearchWithW10Options).search({
              chatId: capturedChatId,
              isolationKey: capturedIsolation,
              query: vectorQuery,
              signal: preGenAbort.signal,
              excludeRowKeys,
              vectorMirror,
            });
            extraMeta['vectorHitCount'] = vecResult.hits.length;
            if (!isScopeActive()) {
              abortSendForLostScope();
              return;
            }

            if (!vecResult.ok && !vecResult.pausedByRecall && vecResult.skipped !== true) {
              this.stopHostGenerationInternally();
              this.markStoppedSendForRetry();
              this.notify('error', SUMMARY_RECALL_FAILED_STOP_NOTICE, '交火召回失败');
              extraMeta['vectorStopped'] = true;
              return;
            }

            // PW-25/PW-26: a graceful skip (unconfigured / empty index /
            // below min rows / paused) proceeds with the send and must NOT
            // overwrite/truncate the worldbook 纪要索引 entry.
            const vectorSkipped = vecResult.skipped === true || vecResult.pausedByRecall === true;
            if (vectorSkipped) {
              extraMeta['vectorSkipped'] = vecResult.skippedReason
                ?? (vecResult.pausedByRecall === true ? 'paused_by_recall' : 'skipped');
            }

            if (vecResult.ok && !vectorSkipped && hasCrossfireWriter(this.vector)) {
              const targetBook = await this.resolveWorldbookAutoSyncTarget();
              if (!isScopeActive()) {
                abortSendForLostScope();
                return;
              }
              if (targetBook) {
                const catalog = this.table.getCatalog();
                const writeRes = await this.vector.writeCrossfireSummaryIndexToWorldbook({
                  targetBook,
                  hits: vecResult.hits,
                  recentFixedRows,
                  totalRowCount: countChronicleRows(catalog),
                  isolationKey: capturedIsolation,
                });
                extraMeta['crossfireIndexOk'] = writeRes.ok;
                if (!isScopeActive()) {
                  abortSendForLostScope();
                  return;
                }
                if (!writeRes.ok && writeRes.skippedReason !== 'worldbook_unavailable') {
                  this.stopHostGenerationInternally();
                  this.markStoppedSendForRetry();
                  this.notify('error', SUMMARY_RECALL_FAILED_STOP_NOTICE, '交火召回失败');
                  extraMeta['vectorStopped'] = true;
                  return;
                }
              }
            }
          } catch (error: unknown) {
            if (!isScopeActive()) {
              abortSendForLostScope();
              return;
            }
            this.logger.warn(`[HostEventRouter] Crossfire vector recall failed: ${errorMessage(error)}`);
            this.stopHostGenerationInternally();
            this.markStoppedSendForRetry();
            this.notify('error', SUMMARY_RECALL_FAILED_STOP_NOTICE, '交火召回失败');
            extraMeta['vectorStopped'] = true;
            return;
          }
        }
      }

      // ── Step 2: Planning slot (standalone recall OR plot progression) ──
      // (`pendingStrategy2Writeback` is hoisted above the try — see PR-20.)
      let userInputForAgent = pendingTextInBox;
      const chatForContext = this.host.getChat();
      const recentAiMessages = collectRecentAiMessages(chatForContext);
      const recentMessages = collectRecentMessages(chatForContext);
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
            const recallEngine = typeof this.recall.getSettings === 'function'
              ? this.recall.getSettings()?.engine
              : undefined;
            const recallProgressHandle = recallEngine !== 'local'
              ? this.notify(
                  'info',
                  '正在用决策模型挑选相关纪要，请稍候...',
                  '决策召回',
                  {
                    category: 'planning',
                    durationMs: 0,
                    persistent: true,
                    action: {
                      label: '终止',
                      onClick: () => {
                        preGenAbort.abort();
                        this.notify('info', '决策召回已被用户终止。', '决策召回', { category: 'planning' });
                      },
                    },
                  },
                )
              : undefined;
            let recallResult: Awaited<ReturnType<IRecallDomain['runRecall']>> | null = null;
            try {
              recallResult = await this.recall.runRecall({
                userInput,
                recentMessages: recentAiMessages,
                catalog,
                signal: preGenAbort.signal,
              });
            } catch (error: unknown) {
              // PW-18: a standalone-recall internal error warns and the user's
              // message still sends normally — never stops generation and
              // never deletes the user's floor. A manual user abort (the
              // progress-toast 终止 action aborts `preGenAbort`) still stops.
              if (preGenAbort.signal.aborted) {
                return { action: 'aborted', manual: true, restoreText: userInput };
              }
              const recallErrorTitle = recallEngine === 'local' ? '本地算法召回' : '决策召回';
              extraMeta['recallStatus'] = 'error';
              this.logger.warn(
                `[HostEventRouter] Standalone recall failed, sending without recall (${recallErrorTitle}): ${errorMessage(error)}`,
              );
              this.notify(
                'warning',
                `${recallErrorTitle}出错，本次没带召回纪要、照常发送。详情见运行日志。`,
                recallErrorTitle,
              );
              return { action: 'skipped' };
            } finally {
              recallProgressHandle?.dismiss();
            }
            if (!recallResult) {
              return { action: 'skipped' };
            }
            extraMeta['recallStatus'] = recallResult.status;
            const recallDetail = recallResult as unknown as {
              readonly skipped?: boolean;
              readonly warning?: string;
              readonly skipReason?: string;
            };
            if (recallResult.status === 'aborted') {
              return { action: 'aborted', manual: true, restoreText: userInput };
            }
            // Missing/empty chronicle (skipped/empty/disabled) proceeds smoothly:
            // the user's message goes out as-is, never a stop + floor deletion.
            if (
              recallDetail.skipped === true
              || recallResult.status === 'empty'
              || recallResult.status === 'disabled'
              || (recallResult.status as string) === 'skipped'
            ) {
              if (recallDetail.warning) {
                this.notify('warning', recallDetail.warning, '决策召回');
              }
              return { action: 'skipped' };
            }
            if (recallResult.status === 'error') {
              // PW-18: standalone recall errors warn and proceed — never stop
              // the send or delete the user's floor (manual abort above and
              // the `aborted` status branch still stop as before).
              const recallErrorTitle = recallResult.engine === 'local' || recallEngine === 'local'
                ? '本地算法召回'
                : '决策召回';
              this.notify(
                'warning',
                `${recallErrorTitle}出错，本次没带召回纪要、照常发送。详情见运行日志。`,
                recallErrorTitle,
              );
              return { action: 'skipped' };
            }
            const recallTitle = recallResult.engine === 'local' ? '本地算法召回' : '决策召回';
            if (recallDetail.warning && recallResult.formattedBlock.trim().length > 0) {
              this.notify('warning', recallDetail.warning, recallTitle);
            }
            if (recallResult.formattedBlock.trim().length > 0) {
              const selectedList = Array.isArray(recallResult.selected) ? recallResult.selected : [];
              const fixedCount = selectedList.filter(item => item.pinned).length;
              const pickedCount = Math.max(0, selectedList.length - fixedCount);
              if (selectedList.length > 0) {
                this.notify(
                  'success',
                  `已带上 ${selectedList.length} 条纪要（最新 ${fixedCount} 条 + 挑选 ${pickedCount} 条）。`,
                  recallTitle,
                  { category: 'plan_ok' },
                );
              }
              // `formattedBlock` already embeds `userInput` exactly once (see
              // `buildDecisionRecallFinalMessage`) — never prepend it again.
              return {
                action: 'planned',
                finalMessage: recallResult.formattedBlock,
              };
            }
            return { action: 'skipped' };
          }

          extraMeta['mode'] = 'plot_progression';
          // Do NOT force a single global worldbookText: the plot domain collects
          // per task (its resolver reads plotSettings.plotWorldbookConfig with
          // top-level fallback) and produces distinct $1 / $9 texts per task.
          // Recent context here is AI-only, narrowed by the active preset's
          // contextTurns + extract/exclude rules when a preset is readable.
          let plotRecentMessages: readonly string[] = recentAiMessages;
          try {
            const preset = typeof this.plot.getActivePreset === 'function'
              ? this.plot.getActivePreset()
              : undefined;
            if (preset) {
              const filtered = filterRecentMessagesForContext(recentAiMessages, {
                contextTurns: preset.contextTurns,
                contextExtractRules: preset.contextExtractRules,
                contextExcludeRules: preset.contextExcludeRules,
              });
              if (filtered) plotRecentMessages = filtered;
            }
          } catch {
            // Preset unreadable: the domain re-derives $7 from host chat itself.
          }
          const plotProgressHandle = this.notify(
            'info',
            '正在读取过往的记忆并分析，请稍后...',
            '剧情推进',
            {
              category: 'planning',
              durationMs: 0,
              persistent: true,
              action: {
                label: '终止',
                onClick: () => {
                  preGenAbort.abort();
                  this.plot.abortActiveRun?.();
                  this.notify('info', '规划任务已被用户中止。', '剧情推进', { category: 'planning' });
                },
              },
            },
          );
          let plotResult: Awaited<ReturnType<IPlotDomain['runPlotProgression']>>;
          try {
            plotResult = await this.plot.runPlotProgression({
              userInput,
              recentMessages: plotRecentMessages,
              catalog,
              signal: preGenAbort.signal,
            });
          } finally {
            plotProgressHandle?.dismiss();
          }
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
            // Match legacy master `plot-planning-ui.ts`: report aggregated tags
            // and task completion summary once planning succeeds.
            const mergedTagNames = plotResult.mergedTags && typeof plotResult.mergedTags === 'object'
              ? Object.keys(plotResult.mergedTags).filter(k => String(plotResult.mergedTags[k] ?? '').trim().length > 0)
              : [];
            if (mergedTagNames.length > 0) {
              this.notify(
                'info',
                `已成功聚合 [${mergedTagNames.join(', ')}] 标签内容并注入。`,
                '标签摘取',
                { muteable: true },
              );
            }
            const taskResults = Array.isArray(plotResult.taskResults) ? plotResult.taskResults : [];
            if (taskResults.length > 0) {
              const okCount = taskResults.filter(
                item => item.status === 'ok' || item.status === 'delegated_recall',
              ).length;
              const hasPartialFailure = okCount < taskResults.length;
              if (hasPartialFailure) {
                this.notify(
                  'warning',
                  `剧情规划完成，${okCount}/${taskResults.length} 个任务成功。`,
                  '部分成功',
                  { category: 'plan_ok' },
                );
              } else {
                this.notify(
                  'success',
                  `剧情规划成功，共完成 ${okCount} 个任务。`,
                  '规划成功',
                  { category: 'plan_ok' },
                );
              }
            }
            // Legacy master parity: replacement injection — `finalInjectionText`
            // IS the complete replacement message (rendered from
            // `finalSystemDirective` / `injectTemplate`, which embeds `$8` /
            // `{{userInput}}` wherever the preset wants the user's input).
            // Never prepend `userInput` again as additive injection.
            return {
              action: 'planned',
              finalMessage: plotResult.finalInjectionText,
            };
          }
          return { action: 'skipped' };
        };

        const chatNow = this.host.getChat();
        if (chatNow.length === 0) {
          // Empty chat: nothing to plan against (matches baseline early return).
          extraMeta['planningSkipped'] = 'empty_chat';
          this.userSendIntentConsumed = true;
        } else {
        const lastIndex = chatNow.length - 1;
        const lastMessage = lastIndex >= 0 ? chatNow[lastIndex] : undefined;

        if (lastMessage && lastMessage.is_user === true) {
          // ── Strategy 1: last floor is already a user floor ──
          const originalMessage = String(lastMessage.mes ?? '');
          userInputForAgent = originalMessage;
          const s1 = await runPlanning(originalMessage);
          if (!isScopeActive()) {
            abortSendForLostScope();
            return;
          }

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
            this.markStoppedSendForRetry();
            this.notify(
              'error',
              s1.action === 'aborted'
                ? '剧情推进已取消，本次生成已停止。请重新发送。'
                : '剧情推进失败，本次生成已停止。已保留你的输入，可稍后重新发送。',
              '剧情推进',
            );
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
          if (!isScopeActive()) {
            abortSendForLostScope();
            return;
          }

          if (s2.action === 'planned' && s2.finalMessage !== undefined) {
            const hasStrategy2Target = typeof this.host.setSendTextareaValue === 'function' || paramsRec !== null;
            if (hasStrategy2Target) {
              // Defer writing to `#send_textarea` until ALL pre-gen awaits
              // (including Step 3 Agent decision & blocked-entry warming) finish,
              // so the final writeback runs on the last synchronous tick before
              // returning to the host (matching d681465c: host immediately reads
              // & clears `#send_textarea` and sends it out, never sitting visibly
              // in the input box during Agent waits or leaving injected text
              // stuck if Step 3 is stopped/aborted).
              pendingStrategy2Writeback = s2.finalMessage;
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
            this.notify(
              'error',
              s2.action === 'aborted'
                ? '剧情推进已取消，本次生成已停止。请重新发送。'
                : '剧情推进失败，本次生成已停止。已保留你的输入，可稍后重新发送。',
              '剧情推进',
            );
            return;
          }
        }
        } // close non-empty chat

        // Consume the recorded send intent so a duplicate/programmatic
        // GENERATION_AFTER_COMMANDS for the same send cannot re-run planning.
        this.userSendIntentConsumed = true;
      }

      // When planning did not run (regenerate/swipe/continue reuse turns, or
      // planning disabled), the agent input is the latest user floor itself.
      if (!userInputForAgent && lastIsUserFloor && typeof lastAtStart?.mes === 'string' && lastAtStart.mes.length > 0) {
        userInputForAgent = lastAtStart.mes;
      }
      // Regenerate/swipe with an AI tail and an empty composer: recover the
      // clean text of the most recent user floor so the agent approval key
      // (`userFloorKey`, derived from this input) matches the original turn
      // and the agent never runs an empty-input decision.
      if (!userInputForAgent && isRegenerateOrSwipe && !lastIsUserFloor && !pendingTextInBox.trim()) {
        userInputForAgent = findMostRecentUserFloorText(this.host.getChat());
      }

      // ── Step 3: Agent worldbook control (supports manual worldbookScope) ──
      if (shouldRunAgent && isScopeActive()) {
        await this.runAgentWorldbookControl({
          sections,
          userInput: userInputForAgent,
          recentContext: recentMessages.join('\n'),
          extraMeta,
          isScopeActive,
          reuseType: isReuseType && !retryOfStoppedSend,
          signal: preGenAbort.signal,
          capturedChatId,
          capturedIsolation,
        });
      } else if (shouldRunAgent && !isScopeActive()) {
        abortSendForLostScope();
      }

      // Final synchronous Strategy 2 writeback right before returning to the
      // host: zero awaits follow this point, so TauriTavern's Generate()
      // immediately reads & clears `#send_textarea` and sends the injected
      // message straight out (never leaving it sitting in the input box).
      applyPendingStrategy2Writeback();
    } catch (error: unknown) {
      extraMeta['error'] = errorMessage(error);
      this.logger.error(`[HostEventRouter] handleGenerationAfterCommands failed: ${errorMessage(error)}`);
      // PR-20: an unexpected non-abort error (typically Step 3 Agent
      // control) must not silently drop an already-computed Strategy 2
      // planning result. `applyPendingStrategy2Writeback` itself re-checks
      // scope-active / not-stopped (an abort-trip makes the scope inactive),
      // so aborted sends still never write the injected text back.
      if (pendingStrategy2Writeback !== null && !preGenAbort.signal.aborted && isScopeActive()) {
        try {
          applyPendingStrategy2Writeback();
          extraMeta['strategy2WritebackAfterError'] = true;
        } catch (writebackError: unknown) {
          this.logger.warn(
            `[HostEventRouter] Strategy 2 writeback after error failed: ${errorMessage(writebackError)}`,
          );
        }
      }
    } finally {
      this.planningInFlight = false;
      if (this.activePreGenAbort === preGenAbort) {
        this.activePreGenAbort = null;
      }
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
    readonly reuseType?: boolean;
    readonly signal?: AbortSignal;
    readonly capturedChatId?: string | null;
    readonly capturedIsolation?: string;
  }): Promise<void> {
    const capturedChatId = params.capturedChatId !== undefined ? params.capturedChatId : this.host.getChatId();
    const capturedIsolation = params.capturedIsolation ?? this.settings.getActiveIsolationCode();

    // Never run an agent decision on an empty reuse-turn input: with no prior
    // user floor to recover, the approval key could never match anyway.
    if (params.reuseType && !params.userInput.trim()) {
      params.extraMeta['agentSkipped'] = 'empty_user_input';
      return;
    }

    // Regenerate/swipe/continue: re-apply the previous turn's approvals for the
    // same chat/isolation/user-floor instead of losing every controlled entry.
    const userFloorKey = `${hashContent(params.userInput)}:${params.userInput.length}`;
    if (params.reuseType && this.lastAgentApprovals
      && this.lastAgentApprovals.chatId === capturedChatId
      && this.lastAgentApprovals.isolationKey === capturedIsolation
      && this.lastAgentApprovals.userFloorKey === userFloorKey) {
      const approvals = this.lastAgentApprovals;
      await this.completionCompat?.setTurnBlockedWorldbookKeys(new Set(approvals.blockedKeys));
      params.extraMeta['agentDecisionOk'] = true;
      params.extraMeta['agentReusedApprovals'] = true;
      if (approvals.selectedEntries.length > 0 && hasAgentGreenlightHost(this.worldbook)) {
        if (typeof this.worldbook.grantTemporaryGreenlights === 'function') {
          await this.restoreActiveGreenlights();
          const granted = await this.worldbook.grantTemporaryGreenlights(approvals.selectedEntries);
          this.activeGreenlightSnapshots = granted;
          params.extraMeta['agentGreenlightsGranted'] = granted.length;
        } else if (approvals.promptBlock) {
          this.completionCompat?.setTurnPromptInjection(approvals.promptBlock);
        }
      }
      return;
    }

    const bookNames = await this.resolveAgentScopeBookNames(params.sections);
    if (bookNames.length === 0) return;
    if (!params.isScopeActive()) return;

    try {
      const decision = await this.worldbook.evaluateAgentDecision({
        userInput: params.userInput,
        recentContext: params.recentContext,
        bookNames,
        signal: params.signal,
      });
      params.extraMeta['agentDecisionOk'] = decision.ok;
      params.extraMeta['agentGreenlightGranted'] = decision.greenlightGranted;
      if (!params.isScopeActive()) return;

      if (!decision.ok) {
        await this.restoreActiveGreenlights();
        this.completionCompat?.setTurnBlockedWorldbookKeys(new Set<string>());
        if (decision.error) {
          this.notify('warning', decision.error, 'Agent 世界书');
        }
        return;
      }

      if (decision.greenlightGranted === false) {
        // The model explicitly withheld this turn: restore native worldbook
        // state, grant nothing, and tell the user.
        await this.restoreActiveGreenlights();
        this.completionCompat?.setTurnBlockedWorldbookKeys(new Set<string>());
        if (decision.selectedEntries.length > 0) {
        this.notify(
          'info',
          `Agent 世界书本轮已放行 ${decision.selectedEntries.length} 条条目。`,
          'Agent 世界书',
          { muteable: true },
        );
      }
      this.lastAgentApprovals = {
          chatId: capturedChatId,
          isolationKey: capturedIsolation,
          userFloorKey,
          selectedEntries: [],
          blockedKeys: new Set<string>(),
        };
        this.notify('warning', decision.reasoning ?? 'Agent 世界书判定：本轮不放行受控条目，已恢复原生世界书。', 'Agent 世界书');
        return;
      }

      const selectedKeys = new Set<string>();
      for (const item of decision.selectedEntries) {
        const uid = String(item.entry.uid).trim();
        selectedKeys.add(`${item.bookName}\u0000${uid}`);
        // Also index by the trimmed book name so scope-name variants match.
        selectedKeys.add(`${item.bookName.trim()}\u0000${uid}`);
      }
      const blockedKeys = new Set<string>();
      for (const bookName of bookNames) {
        const resolvedName = await this.resolveRawBookName(bookName);
        const entryBooks = resolvedName && resolvedName !== bookName ? [resolvedName, bookName] : [bookName];
        const seenUids = new Set<string>();
        for (const entryBook of entryBooks) {
          let entries: Awaited<ReturnType<IHostGateway['getWorldbookEntries']>> = [];
          try {
            entries = await this.host.getWorldbookEntries(entryBook);
          } catch {
            entries = [];
          }
          for (const entry of entries) {
            let hasStoredSkillMeta = isPresentStoredSkillMeta(
              lookupStoredSkillMetaFromSections(params.sections, entryBook, entry.uid),
            );
            if (!hasStoredSkillMeta) {
              try {
                const reader = this.worldbook as IWorldbookDomain & WorldbookStoredSkillMetaReader;
                if (typeof reader.getStoredSkillMeta === 'function') {
                  hasStoredSkillMeta = isPresentStoredSkillMeta(
                    await reader.getStoredSkillMeta(entryBook, entry.uid),
                  );
                }
              } catch {
                hasStoredSkillMeta = false;
              }
            }
            if (!hasStoredSkillMeta && !parseSkillMeta(entry.comment)) continue;
            const uid = String(entry.uid).trim();
            if (seenUids.has(uid)) continue;
            seenUids.add(uid);
            const realKey = `${resolvedName ?? bookName}\u0000${uid}`;
            const originalKey = `${bookName}\u0000${uid}`;
            if (!selectedKeys.has(realKey) && !selectedKeys.has(originalKey)) {
              blockedKeys.add(realKey);
            }
          }
          if (!params.isScopeActive()) return;
        }
      }
      await this.completionCompat?.setTurnBlockedWorldbookKeys(blockedKeys);

      let promptBlock: string | undefined;
      if (decision.selectedEntries.length > 0 && hasAgentGreenlightHost(this.worldbook)) {
        if (typeof this.worldbook.grantTemporaryGreenlights === 'function') {
          await this.restoreActiveGreenlights();
          const granted = await this.worldbook.grantTemporaryGreenlights(decision.selectedEntries);
          this.activeGreenlightSnapshots = granted;
          params.extraMeta['agentGreenlightsGranted'] = granted.length;
        } else if (typeof this.worldbook.buildSelectedEntriesPromptBlock === 'function') {
          const block = this.worldbook.buildSelectedEntriesPromptBlock(decision.selectedEntries);
          promptBlock = block;
          if (block.trim().length > 0) {
            this.completionCompat?.setTurnPromptInjection(block);
          }
        }
      }

      if (decision.selectedEntries.length > 0) {
        this.notify(
          'info',
          `Agent 世界书本轮已放行 ${decision.selectedEntries.length} 条条目。`,
          'Agent 世界书',
          { muteable: true },
        );
      }
      this.lastAgentApprovals = {
        chatId: capturedChatId,
        isolationKey: capturedIsolation,
        userFloorKey,
        selectedEntries: decision.selectedEntries,
        blockedKeys: new Set(blockedKeys),
        ...(promptBlock !== undefined ? { promptBlock } : {}),
      };
    } catch (error: unknown) {
      params.extraMeta['agentError'] = errorMessage(error);
      this.logger.warn(`[HostEventRouter] Agent worldbook control failed; restoring native state: ${errorMessage(error)}`);
      await this.restoreActiveGreenlights();
    }
  }

  private async resolveRawBookName(bookName: string): Promise<string | null> {
    try {
      if (typeof this.host.resolveRawWorldbookName !== 'function') return null;
      const resolved = await this.host.resolveRawWorldbookName(bookName);
      return typeof resolved === 'string' && resolved.trim().length > 0 ? resolved : null;
    } catch {
      return null;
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

  /**
   * Resolves the generation pairing for an ENDED event (baseline semantics):
   * dry-run entries never enter the queue; a single active context pairs
   * directly; multiple active contexts pair only on an exact type match,
   * otherwise the ended is ambiguous and fails closed with a quarantine window.
   */
  private resolveGenerationPairing(extractedType: string | null): {
    paired: ActiveGenerationEntry | undefined;
    ambiguous: boolean;
  } {
    // Drop any legacy dry-run entries defensively (new STARTEDs never push them).
    for (let i = this.activeGenerations.length - 1; i >= 0; i -= 1) {
      if (this.activeGenerations[i]?.dryRun === true) {
        this.activeGenerations.splice(i, 1);
      }
    }
    if (this.activeGenerations.length === 0) {
      return { paired: undefined, ambiguous: false };
    }
    if (this.activeGenerations.length === 1) {
      const [paired] = this.activeGenerations.splice(0, 1);
      return { paired, ambiguous: false };
    }
    if (extractedType !== null) {
      const matchIndex = this.activeGenerations.findIndex(entry => entry.type === extractedType);
      if (matchIndex >= 0) {
        const [paired] = this.activeGenerations.splice(matchIndex, 1);
        return { paired, ambiguous: false };
      }
    }
    this.activeGenerations.length = 0;
    this.ambiguousEndedQuarantineUntil = this.clock.now() + 2_000;
    return { paired: undefined, ambiguous: true };
  }

  async handleGenerationEnded(generationData?: unknown): Promise<void> {
    if (this.disposed) return;
    if (this.pendingEnded) {
      // Coalesce duplicate ENDEDs dispatched inside the debounce window.
      return this.pendingEnded.promise;
    }

    // Capture epoch/chat/isolation and resolve pairing BEFORE any await, so a
    // chat switch during the debounce or MVU wait can never retarget this chain.
    const capturedEpoch = this.epochGuard.current();
    const capturedChatId = this.host.getChatId();
    const capturedIsolation = this.settings.getActiveIsolationCode();
    const generationSeq = this.foregroundGenerationSeq;
    const extractedType = extractGenerationType(generationData);
    const { paired, ambiguous } = this.resolveGenerationPairing(extractedType);

    let resolveOuter!: () => void;
    const promise = new Promise<void>(resolve => {
      resolveOuter = resolve;
    });
    const state: PendingEndedState = {
      promise,
      resolveWait: () => undefined,
      cancelled: false,
      epoch: capturedEpoch,
      generationSeq,
    };
    this.pendingEnded = state;
    void (async (): Promise<void> => {
      try {
        await this.waitEndedDebounce(state);
        if (this.pendingEnded === state) {
          this.pendingEnded = null;
        }
        await this.executeGenerationEnded({
          capturedEpoch,
          capturedChatId,
          capturedIsolation,
          paired,
          extractedType,
          ambiguous,
          isRerun: false,
          generationSeq,
          cancelled: state.cancelled,
        });
      } finally {
        resolveOuter();
      }
    })();
    return promise;
  }

  private async executeGenerationEnded(args: {
    readonly capturedEpoch: EpochToken;
    readonly capturedChatId: string | null;
    readonly capturedIsolation: string;
    readonly paired: ActiveGenerationEntry | undefined;
    readonly extractedType: string | null;
    readonly ambiguous?: boolean;
    readonly isRerun?: boolean;
    readonly fillOnly?: boolean;
    readonly generationSeq: number;
    readonly cancelled?: boolean;
  }): Promise<void> {
    if (this.disposed) return;
    const span = this.tracer.startSpan('event.generation_ended');
    const extraMeta: Record<string, unknown> = { epoch: args.capturedEpoch };
    const { capturedEpoch, capturedChatId, capturedIsolation, paired } = args;
    const resolvedGenType = args.extractedType ?? paired?.type ?? null;
    const isScopeCurrent = (): boolean =>
      !this.disposed
      && this.epochGuard.isCurrent(capturedEpoch)
      && this.host.getChatId() === capturedChatId
      && this.settings.getActiveIsolationCode() === capturedIsolation
      && (args.isRerun === true || this.foregroundGenerationSeq === args.generationSeq);

    this.completionCompat?.clearTurnInjections();
    // PR-19: floor signature accepted by this run (set once the dedupe
    // checks pass, cleared in the finally below) — master remembers the
    // ended signature at gate-pass time, not only after fill/optimization
    // completes, so a duplicate ENDED during processing is still caught.
    let acceptedEndedSignature: string | null = null;

    try {
      if (args.cancelled === true) {
        extraMeta['skipped'] = 'cancelled_pending_ended';
        return;
      }
      if (paired?.dryRun === true) {
        extraMeta['skipped'] = 'dry_run';
        return;
      }
      if (args.ambiguous === true) {
        extraMeta['skipped'] = 'ambiguous_generation_pairing';
        return;
      }
      // Post-stop recheck: TT dispatches GENERATION_STOPPED after ENDED, so the
      // stopped flag is only authoritative after the debounce window.
      if (this.wasStoppedByUser) {
        this.wasStoppedByUser = false;
        extraMeta['skipped'] = 'stopped_by_user';
        return;
      }
      if (!isScopeCurrent()) {
        extraMeta['skipped'] = 'epoch_stale_or_disposed';
        return;
      }
      if (this.clock.now() < this.ambiguousEndedQuarantineUntil && !args.isRerun) {
        extraMeta['skipped'] = 'ambiguous_generation_quarantine';
        return;
      }

      if (isQuietOrIgnoredGeneration(resolvedGenType)) {
        extraMeta['skipped'] = 'quiet_generation';
        extraMeta['generationType'] = resolvedGenType;
        return;
      }

      await this.restoreActiveGreenlights();
      if (this.wasStoppedByUser) {
        this.wasStoppedByUser = false;
        extraMeta['skipped'] = 'stopped_by_user';
        return;
      }
      if (!isScopeCurrent()) {
        extraMeta['skipped'] = 'epoch_stale_or_disposed';
        return;
      }

      const chatId = capturedChatId ?? undefined;
      const continuationAutomaticTrigger = resolvedGenType === 'regenerate' || resolvedGenType === 'agent_resume';
      if (this.continuationBridge?.claimsGenerationEnded({
        chatId,
        quietLike: false,
        dryRun: false,
        generationSeq: args.generationSeq,
        automaticTrigger: continuationAutomaticTrigger,
      })) {
        const outcome = await this.continuationBridge.onGenerationEnded({
          chatId,
          generationSeq: args.generationSeq,
          automaticTrigger: continuationAutomaticTrigger,
        });
        extraMeta['continuationAction'] = outcome.action;
        // CT-03 (master init.ts decoupling): a claimed/confirmed continuation
        // floor must NOT short-circuit post-generation processing — auto-fill,
        // worldbook/vector sync and content optimization still run below.
        // Only failed/stopped turns (no valid floor to process) skip it.
        if (outcome.action === 'retry_scheduled' || outcome.action === 'exhausted' || outcome.action === 'retry_ready') {
          return;
        }
        if (!isScopeCurrent()) {
          extraMeta['skipped'] = 'epoch_stale_or_disposed';
          return;
        }
      }

      const optSettings = this.optimization.getOptimizationSettings();
      const ignoreMvuForOpt = optSettings.ignoreMvuUpdate === true;

      if (this.mvuGate && !ignoreMvuForOpt && args.fillOnly !== true) {
        const gateRes = await this.mvuGate.waitForSettle();
        extraMeta['mvuGateReason'] = gateRes.reason;
        if (gateRes.mergedIntoExisting) {
          extraMeta['skipped'] = 'mvu_merged_duplicate';
          return;
        }
        if (this.wasStoppedByUser) {
          this.wasStoppedByUser = false;
          extraMeta['skipped'] = 'stopped_by_user';
          return;
        }
        if (!isScopeCurrent()) {
          extraMeta['skipped'] = 'epoch_stale_or_disposed';
          return;
        }
      }

      const materialized = await this.waitForLatestAiFloor(capturedEpoch);
      if (!materialized) {
        extraMeta['skipped'] = this.disposed || !this.epochGuard.isCurrent(capturedEpoch)
          ? 'epoch_stale_or_disposed'
          : 'floor_not_materialized';
        return;
      }

      const { chat, floorIndex, message } = materialized;
      extraMeta['floorIndex'] = floorIndex;

      // Baseline echo guard: an unpaired ENDED whose latest AI floor signature
      // matches the last processed floor is a zero-output duplicate - drop it.
      const floorKey = this.processedFloorKey(capturedChatId, capturedIsolation, floorIndex);
      const currentSignature = buildAiFloorSignature(floorIndex, message.mes);
      // PR-19 in-flight guard: the exact same AI floor signature is already
      // being processed by a concurrent ENDED — a duplicate (paired or
      // unpaired) must not re-run fill/optimization on it.
      if (args.isRerun !== true
        && this.activeEndedSignature !== null
        && currentSignature === this.activeEndedSignature) {
        extraMeta['skipped'] = 'duplicate_ended_in_flight';
        return;
      }
      if (!paired && args.isRerun !== true && currentSignature === this.lastAiFloorSignature) {
        extraMeta['skipped'] = 'echo_duplicate_ended';
        return;
      }
      const priorProcessed = this.processedFloors.get(floorKey);
      const currentHash = hashContent(message.mes);
      if (priorProcessed && priorProcessed.contentHash === currentHash && priorProcessed.fillDone
        && (priorProcessed.optimizationDone || !optSettings.enabled || args.fillOnly === true)) {
        extraMeta['skipped'] = 'already_processed_floor';
        return;
      }
      // Accepted: remember the signature NOW (synchronously, before any
      // further await) so duplicates arriving while fill/optimization is
      // still running — or after an early-return/error path that never
      // reaches the end-of-run recording — are recognised as duplicates.
      // The end-of-run recording below still upgrades it to the final
      // (post-optimization) text signature.
      acceptedEndedSignature = currentSignature;
      this.lastAiFloorSignature = currentSignature;
      this.activeEndedSignature = currentSignature;

      let optimizationDoneFlag = false;
      let gateQualitySkippedFlag = false;
      const applyOptimizedContent = async (
        selectedContent: string,
        improvementCount?: number,
        applyOptions?: { readonly manualMode?: boolean },
      ): Promise<string | null> => {
        if (!isScopeCurrent() || this.wasStoppedByUser) return null;
        const latestChat = this.host.getChat();
        const currentMsg = latestChat[floorIndex];
        if (!currentMsg) return null;
        const originalContent = message.mes;
        const count = improvementCount !== undefined && Number.isFinite(improvementCount)
          ? Math.max(0, Math.floor(improvementCount))
          : (selectedContent !== originalContent ? 1 : 0);
        currentMsg.mes = selectedContent;
        // PR-19: track the rewritten text immediately so a duplicate ENDED
        // arriving during the save window compares against the new text.
        this.lastAiFloorSignature = buildAiFloorSignature(floorIndex, selectedContent);
        // TB-08: persist the true original on the chat message itself so
        //「重新优化（从原文重算）」survives reload/chat-switch; never
        // overwrite an already-persisted original on re-optimization.
        currentMsg.extra = buildPersistedOptimizationExtra(
          currentMsg.extra,
          originalContent,
          this.clock.now(),
          currentMsg['message_id'],
        );
        if (typeof this.host.emitMessageUpdated === 'function') {
          this.host.emitMessageUpdated(floorIndex);
          await this.host.saveChat();
        } else {
          await this.host.setChatMessages(latestChat, { refresh: 'affected' });
          await this.host.saveChat();
        }
        if (!isScopeCurrent()) return null;
        extraMeta['optimizationApplied'] = true;
        optimizationDoneFlag = true;
        const showDiff = optSettings.showDiff === true;
        const seamless = optSettings.seamlessMode === true;
        const appliedEvent: OptimizationAppliedEvent = {
          floorIndex,
          originalContent,
          optimizedContent: selectedContent,
          showDiff,
          seamlessMode: seamless,
          improvementCount: count,
          appliedCount: count,
          loopCount: optSettings.loopCount ?? 1,
          ...(applyOptions?.manualMode ? { manualMode: true } : {}),
        };
        // The handler may present a modal review and await the user; the
        // auto-chain must not block (fill etc.) on that, so the initial
        // invocation is fire-and-forget (sync part still records/queues).
        const invokeAppliedHandler = async (event: OptimizationAppliedEvent): Promise<boolean> => {
          if (!this.onOptimizationApplied) return false;
          try {
            await this.onOptimizationApplied(event);
            return true;
          } catch (error: unknown) {
            this.logger.warn(`[HostEventRouter] onOptimizationApplied failed: ${errorMessage(error)}`);
            return false;
          }
        };
        if (this.onOptimizationApplied) {
          try {
            void Promise.resolve(this.onOptimizationApplied(appliedEvent)).catch((error: unknown) => {
              this.logger.warn(`[HostEventRouter] onOptimizationApplied failed: ${errorMessage(error)}`);
            });
          } catch (error: unknown) {
            this.logger.warn(`[HostEventRouter] onOptimizationApplied failed: ${errorMessage(error)}`);
          }
        }
        const doneText = buildOptimizationCompletionText_ACU(count, optSettings.loopCount);
        if (applyOptions?.manualMode) {
          // Manual confirm already showed the per-loop diff; completion
          // feedback is the success toast (d681465c manual finish).
          this.notify('success', doneText, '正文替换', { muteable: true });
        } else if (showDiff && !seamless) {
          // TB-05: read-only diff review is presented by the registered
          // handler (content-replace-store, with「重新优化」); no toast —
          // the dialog itself is the feedback.
        } else if (showDiff && seamless) {
          // TB-05: seamless mode must not pop a modal; toast with an
          // actionable「查看对比」entry (`muteable: false` bypasses 静默).
          this.notify('success', doneText, '正文替换', {
            muteable: false,
            action: {
              label: '查看对比',
              onClick: async () => {
                const handled = await invokeAppliedHandler({ ...appliedEvent, openReview: true });
                if (!handled) {
                  this.notify(
                    'info',
                    `替换前的原文：\n${originalContent}\n\n优化后的正文：\n${selectedContent}`,
                    '正文替换完成',
                    { muteable: false },
                  );
                }
              },
            },
          });
        } else {
          this.notify('success', doneText, '正文替换', { muteable: true });
        }
        return selectedContent;
      };

      const runOptimization = async (): Promise<string | null> => {
        if (!optSettings.enabled || args.fillOnly === true || !isScopeCurrent()) {
          return null;
        }
        const recentContext = collectRecentMessages(chat.slice(0, floorIndex)).join('\n');
        interface OptRunOutcome {
          readonly selectedContent: string | null;
          readonly appliedCount: number;
          readonly status: string;
        }
        const runOptimizationDetailed = async (
          contentOverride?: string,
          runOptions?: { readonly manual?: boolean; readonly loopCount?: number; readonly bypassGate?: boolean },
        ): Promise<OptRunOutcome> => {
          // Carry the chat scope explicitly so the optimization original-cache
          // key (`chatId::floorIndex`) matches regardless of seeding order.
          // (Typed via a widened local request: the shared contract omits
          // `chatId`/`manual`/`loopCount`, the concrete domain honors them.)
          const optRequest: {
            messageId: string;
            content: string;
            recentContext: string;
            chatId?: string;
            manual?: boolean;
            bypassGate?: boolean;
            loopCount?: number;
          } = {
            messageId: String(floorIndex),
            content: contentOverride ?? message.mes,
            recentContext,
            chatId: this.host.getChatId() ?? undefined,
            ...(runOptions?.manual ? { manual: true } : {}),
            ...(runOptions?.bypassGate ? { bypassGate: true } : {}),
            ...(runOptions?.loopCount !== undefined ? { loopCount: runOptions.loopCount } : {}),
          };
          const optResult = await this.optimization.optimizeContent(optRequest) as OptimizationResultExtended;
          extraMeta['optimizationStatus'] = optResult.status;
          // TB-06: gate failure -> warning toast, replacement still proceeds.
          if (isDecisionGateFailureOutcome(optResult.gateOutcome)) {
            this.notify(
              'warning',
              `决策判定失败（${decisionGateFailureDetail(optResult.gateOutcome)}），本楼照常替换`,
              '正文替换',
            );
          }
          // TB-06: gate judged quality good -> info toast + record the floor
          // as processed so duplicate ENDED events never re-run the gate.
          if (optResult.status === 'skipped_by_gate' && isDecisionGateQualitySkipOutcome(optResult.gateOutcome)) {
            gateQualitySkippedFlag = true;
            optimizationDoneFlag = true;
            this.notify('info', '替换前判定：本楼正文质量良好，无需替换。', '正文替换');
            const recorder = this.optimization as unknown as OptimizationDomainGateRecorder;
            if (typeof recorder.recordAutoOptimizationProcessed === 'function') {
              try {
                await recorder.recordAutoOptimizationProcessed(
                  String(floorIndex),
                  contentOverride ?? message.mes,
                  this.host.getChatId() ?? undefined,
                );
              } catch {
                // Router-level processed marking below still dedups.
              }
            }
            return { selectedContent: null, appliedCount: 0, status: optResult.status };
          }
          if (optResult.status === 'error' && optResult.error) {
            this.notify('warning', `正文优化失败：${optResult.error}`, '正文替换');
          }
          if (optResult.status !== 'ok' || !optResult.selectedContent) {
            return { selectedContent: null, appliedCount: 0, status: optResult.status };
          }
          const appliedCount = optResult.appliedCount !== undefined && Number.isFinite(optResult.appliedCount)
            ? Math.max(0, Math.floor(optResult.appliedCount))
            : (optResult.candidates?.[0]?.appliedCount !== undefined
              ? Math.max(0, Math.floor(optResult.candidates[0].appliedCount!))
              : (optResult.selectedContent !== (contentOverride ?? message.mes) ? 1 : 0));
          return { selectedContent: optResult.selectedContent, appliedCount, status: optResult.status };
        };

        if (!optSettings.autoApply && !optSettings.seamlessMode) {
          const handler = this.onManualOptimizationReview;
          if (!handler) {
            extraMeta['optimizationStatus'] = 'manual_review_unavailable';
            this.notify(
              'warning',
              '手动确认模式下尚未接入优化确认界面，本轮正文替换已跳过。',
              '正文替换',
            );
            return null;
          }
          // TB-07: per-loop confirmation. Each loop runs ONE domain pass on
          // the working content (previously confirmed loops feed the next;
          // a skipped loop keeps the working content and continues — it
          // must not silently skip every remaining loop). Only the final
          // accumulated content is written back, once.
          const totalLoops = Math.max(
            1,
            Math.min(10, Math.floor(optSettings.loopCount ?? 1) || 1),
          );
          let workingContent = message.mes;
          let confirmedContent: string | null = null;
          let confirmedCount = 0;
          let reoptimizeAttempts = 0;
          let loopIndex = 1;
          while (loopIndex <= totalLoops) {
            if (!isScopeCurrent() || this.wasStoppedByUser) {
              extraMeta['optimizationStatus'] = 'manual_review_stale';
              return null;
            }
            const pendingRef: { current: OptRunOutcome | null } = { current: null };
            const runForThisLoop = async (): Promise<string | null> => {
              const outcome = await runOptimizationDetailed(workingContent, {
                manual: true,
                loopCount: 1,
                bypassGate: loopIndex > 1,
              });
              pendingRef.current = outcome;
              return outcome.selectedContent;
            };
            const reviewEvent: ManualOptimizationReviewEvent = {
              floorIndex,
              message,
              recentContext,
              showDiff: optSettings.showDiff === true,
              originalContent: workingContent,
              currentLoop: loopIndex,
              totalLoops,
              loopCount: totalLoops,
              runOptimization: runForThisLoop,
            };
            const decision: ManualOptimizationReviewDecision = await handler(reviewEvent);
            if (!isScopeCurrent() || this.wasStoppedByUser) {
              extraMeta['optimizationStatus'] = 'manual_review_stale';
              return null;
            }
            // Parse the decision (explicit actions first; any other
            // non-empty string remains legacy approved-content).
            type ParsedDecision =
              | { readonly kind: 'apply'; readonly content?: string }
              | { readonly kind: 'skip' }
              | { readonly kind: 'cancel' }
              | { readonly kind: 'reoptimize' };
            const parseDecision = (value: ManualOptimizationReviewDecision): ParsedDecision => {
              if (value === true || value === 'apply') return { kind: 'apply' };
              if (value === 'skip') return { kind: 'skip' };
              if (value === 'cancel') return { kind: 'cancel' };
              if (value === 'reoptimize') return { kind: 'reoptimize' };
              if (typeof value === 'string' && value.trim().length > 0) {
                return { kind: 'apply', content: value };
              }
              if (isRecord(value)) {
                const action = value['action'];
                if (action === 'apply' || action === 'skip' || action === 'cancel' || action === 'reoptimize') {
                  const c = value['content'];
                  return action === 'apply' && typeof c === 'string' && c.length > 0
                    ? { kind: 'apply', content: c }
                    : { kind: action };
                }
              }
              // false/null/undefined legacy no-decision = skip this loop.
              return { kind: 'skip' };
            };
            const parsed = parseDecision(decision);
            if (gateQualitySkippedFlag) {
              // Gate already judged this floor good: abort all remaining
              // loops instead of re-running optimization per loop.
              extraMeta['optimizationStatus'] = 'skipped_by_gate';
              return null;
            }
            if (parsed.kind === 'cancel') {
              extraMeta['optimizationStatus'] = 'manual_cancelled';
              return null;
            }
            if (parsed.kind === 'reoptimize') {
              // Re-run THIS loop from the same working content; confirmed
              // earlier loops are kept. Bounded to avoid a stuck handler.
              reoptimizeAttempts += 1;
              if (reoptimizeAttempts > 10) {
                loopIndex += 1;
              }
              continue;
            }
            reoptimizeAttempts = 0;
            if (parsed.kind === 'skip') {
              // Skip only this loop: working content (incl. previously
              // confirmed loops) carries into the next loop / final write.
              loopIndex += 1;
              continue;
            }
            const approved = parsed.content ?? pendingRef.current?.selectedContent
              ?? await runForThisLoop();
            if (!approved) {
              if (gateQualitySkippedFlag) {
                extraMeta['optimizationStatus'] = 'skipped_by_gate';
                return null;
              }
              // Run produced nothing this loop: treat as skipping this loop.
              loopIndex += 1;
              continue;
            }
            confirmedContent = approved;
            workingContent = approved;
            confirmedCount += pendingRef.current?.appliedCount ?? 0;
            loopIndex += 1;
          }
          if (confirmedContent === null || confirmedContent === message.mes) return null;
          return applyOptimizedContent(confirmedContent, confirmedCount || undefined, { manualMode: true });
        }

        const optProgressHandle = this.notify(
          'info',
          '正在进行正文优化...',
          '正文替换',
          {
            muteable: false,
            durationMs: 0,
            persistent: true,
            action: {
              label: '取消优化',
              onClick: () => {
                this.optimization.cancelContentOptimization?.('正文优化已取消。');
                this.notify('warning', '正文优化已取消。', '正文替换');
              },
            },
          },
        );
        let selected: string | null = null;
        let appliedCount: number | undefined;
        try {
          const outcome = await runOptimizationDetailed();
          selected = outcome.selectedContent;
          appliedCount = outcome.appliedCount;
        } finally {
          optProgressHandle?.dismiss();
        }
        if (!selected) return null;
        return applyOptimizedContent(selected, appliedCount);
      };

      const runAutoFill = async (overrideMessageText?: string): Promise<void> => {
        if (this.mvuGate && ignoreMvuForOpt) {
          const gateRes = await this.mvuGate.waitForSettle();
          extraMeta['mvuGateFillReason'] = gateRes.reason;
          if (gateRes.mergedIntoExisting) {
            extraMeta['fillSkipped'] = 'mvu_merged_duplicate';
            return;
          }
          // A user stop (or gate invalidation / scope loss) during the MVU
          // settle must abort the fill — never fill a stopped generation.
          if (!isScopeCurrent() || this.wasStoppedByUser || gateRes.reason === 'invalidated') {
            if (this.wasStoppedByUser) {
              this.wasStoppedByUser = false;
              extraMeta['fillSkipped'] = 'stopped_by_user';
            } else if (gateRes.reason === 'invalidated') {
              extraMeta['fillSkipped'] = 'mvu_gate_invalidated';
            } else {
              extraMeta['fillSkipped'] = 'epoch_stale_or_disposed';
            }
            return;
          }
        }
        if (!isScopeCurrent()) return;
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
          // Coalesce into a fill-only rerun after the in-flight fill settles.
          // NEVER synthesize a full GENERATION_ENDED here: that would consume
          // the pairing queue entry of the next real generation.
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
        // PR-17 rerun parity: an explicit rerun (MVU W5 / coalesced pending
        // fill) means the processed-floor credential was already cleared by
        // the caller — the planner's echo/watermark guards must not then
        // silently swallow the rerun fill for the unchanged latest floor.
        // Reset only the tracking that points at this latest floor.
        if (args.isRerun === true) {
          this.lastAutoFillEchoFingerprint = null;
          if (this.lastFilledFloorIndex === floorIndex) {
            this.lastFilledFloorIndex = -1;
          }
          for (const [sheetKey, tracked] of [...this.sheetLastTrackedAiFloor.entries()]) {
            if (tracked >= totalAiFloorCount) {
              this.sheetLastTrackedAiFloor.delete(sheetKey);
            }
          }
        }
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

        // Snapshot chronicle entries BEFORE the fill mutates the catalog:
        // background compression later diffs against this so a chat switch
        // (or first fill) never batch-compresses the whole history.
        const preFillChronicleEntries: ChronicleEntryInput[] =
          extractChronicleCompressionData(this.table.getCatalog())?.entries ?? [];

        const controller = new AbortController();
        this.activeFillAbort = controller;
        this.activeFillFloorIndex = floorIndex;
        this.fillInFlight = true;

        const fillProgressHandle = this.notify(
          'info',
          `正在自动填表（共 ${decision.eligibleSheetKeys.length} 个表格），请稍候...`,
          '自动填表',
          {
            category: 'table_ok',
            durationMs: 0,
            persistent: true,
            action: {
              label: '终止',
              onClick: () => {
                this.wasStoppedByUser = true;
                controller.abort();
                this.notify(
                  'warning',
                  '填表任务已由用户终止，当前任务与后续批次将立即停止。',
                  '自动填表',
                  { category: 'table_ok' },
                );
              },
            },
          },
        );

        try {
          const fillSpan = this.tracer.startSpan(
            'table.auto_fill',
            { floorIndex, targetSheets: decision.eligibleSheetKeys },
            span.runId,
          );
          let fillOk = false;
          let fillAborted = false;
          let firstFillError = '';
          const revertedLockItems: RevertedLockItem[] = [];
          try {
            const fillResult = await this.table.runFillBatch({
              mode: 'auto',
              targetSheetKeys: decision.eligibleSheetKeys,
              messageIndex: floorIndex,
              signal: controller.signal,
            });
            fillOk = fillResult.ok;
            const fillDetail = fillResult as unknown as {
              readonly aborted?: boolean;
              readonly results?: readonly {
                readonly ok?: boolean;
                readonly error?: string;
                readonly revertedLockItems?: readonly RevertedLockItem[];
              }[];
            };
            fillAborted = fillDetail.aborted === true;
            if (Array.isArray(fillDetail.results)) {
              for (const res of fillDetail.results) {
                if (Array.isArray(res.revertedLockItems)) {
                  revertedLockItems.push(...res.revertedLockItems);
                }
                if (!firstFillError && res.ok === false && typeof res.error === 'string' && res.error.trim()) {
                  firstFillError = res.error.trim();
                }
              }
            }
            fillSpan.end({ ok: fillResult.ok, groupsProcessed: fillResult.groupsProcessed });
          } catch (error: unknown) {
            fillSpan.end({ ok: false, error: errorMessage(error) });
            if (!controller.signal.aborted && isScopeCurrent()) {
              this.notify('error', `自动填表失败：${errorMessage(error)}`, '自动填表', { category: 'error' });
            }
            throw error;
          } finally {
            fillProgressHandle?.dismiss();
          }

          if (!isScopeCurrent()) {
            extraMeta['abortedReason'] = 'stale_epoch_after_fill';
            return;
          }

          if (revertedLockItems.length > 0) {
            this.notify(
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
            this.notify(
              'success',
              `数据库更新成功（已更新 ${decision.eligibleSheetKeys.length} 个表格）。`,
              '自动填表',
              { category: 'table_ok' },
            );
          } else if (!fillAborted && !controller.signal.aborted) {
            this.notify(
              'error',
              firstFillError ? `自动填表失败：${firstFillError}` : '自动填表失败，请查看运行日志。',
              '自动填表',
              { category: 'error' },
            );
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
              this.invalidateBlockedWorldbookEntryTexts();
            }

            if (
              activeChatId
              && (this.settings.getSnapshot().globalMeta.summaryVectorIndexModeGlobal || this.vector.getConfig().enabled)
              && !this.disposed
              && this.epochGuard.isCurrent(capturedEpoch)
            ) {
              const vecResult = await this.syncVectorChronicleIndex({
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

            this.chronicleShadow = {
              chatId: activeChatId,
              isolationKey,
              entries: extractChronicleCompressionData(updatedCatalog)?.entries ?? [],
            };

            const tokenSavings = this.optimization.getTokenSavingsSettings();
            if (
              tokenSavings.enabled
              && tokenSavings.autoChronicle
              && !this.disposed
              && this.epochGuard.isCurrent(capturedEpoch)
            ) {
              void this.runBackgroundChronicleCompression(updatedCatalog, floorIndex, capturedEpoch, preFillChronicleEntries);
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
            this.activeFillFloorIndex = null;
          }
          if (this.pendingFillRerun && !this.disposed && this.epochGuard.isCurrent(capturedEpoch)) {
            this.pendingFillRerun = false;
            // Fill-only rerun: re-materializes the latest floor and re-checks
            // eligibility/dedup, without touching the generation pairing queue.
            void this.executeGenerationEnded({
              capturedEpoch,
              capturedChatId,
              capturedIsolation,
              paired: undefined,
              extractedType: null,
              isRerun: true,
              fillOnly: true,
              generationSeq: this.foregroundGenerationSeq,
            });
          }
          this.maybeRunDeferredEditedReload();
        }
      };

      // ── Decoupled 4-mode scheduling between optimization & auto-fill ──
      let finalOptimizedText: string | null = null;
      if (args.fillOnly === true) {
        await runAutoFill();
      } else if (optSettings.parallelMode === true) {
        const [optimized] = await Promise.all([runOptimization(), runAutoFill()]);
        finalOptimizedText = optimized;
      } else if (optSettings.autoApply || optSettings.seamlessMode) {
        const replaced = await runOptimization();
        finalOptimizedText = replaced;
        await runAutoFill(replaced ?? undefined);
      } else {
        await runOptimization();
        await runAutoFill();
      }

      // Record the processed-floor credential (echo/dedup + MVU rerun wiring).
      if (!this.disposed && this.epochGuard.isCurrent(capturedEpoch)) {
        const finalText = finalOptimizedText ?? message.mes;
        const existing = this.processedFloors.get(floorKey);
        this.processedFloors.set(floorKey, {
          contentHash: hashContent(finalText),
          optimizationDone: optimizationDoneFlag || existing?.optimizationDone === true || !optSettings.enabled,
          fillDone: extraMeta['fillOk'] === true || existing?.fillDone === true,
        });
        this.lastAiFloorSignature = buildAiFloorSignature(floorIndex, finalText);
      }
    } catch (error: unknown) {
      extraMeta['error'] = errorMessage(error);
      this.logger.error(`[HostEventRouter] handleGenerationEnded failed: ${errorMessage(error)}`);
    } finally {
      if (acceptedEndedSignature !== null && this.activeEndedSignature === acceptedEndedSignature) {
        this.activeEndedSignature = null;
      }
      span.end(extraMeta);
    }
  }

  private async runBackgroundChronicleCompression(
    catalog: TableCatalog,
    floorIndex: number,
    capturedEpoch: EpochToken,
    changedFrom?: readonly ChronicleEntryInput[],
  ): Promise<void> {
    if (!hasBatchUpdateRows(this.table)) return;
    // ONLY the target chronicle body column of the compression sheet
    // (`总体大纲` excluded) — never concatenate all columns into one cell.
    const after = extractChronicleCompressionData(catalog);
    if (!after) return;

    const uncompressed = after.entries.filter(entry => this.lastCompressedRowHashes.get(entry.rowId) !== entry.text);
    // Diff against the pre-fill snapshot: only new/changed rows compress, so
    // switching chats never batch-compresses the entire historical chronicle.
    const changed = changedFrom
      ? selectChangedChronicleEntries(changedFrom, uncompressed)
      : uncompressed;
    if (changed.length === 0) return;
    const allCandidates = changed
      .map(entry => {
        const row = after.rowByRowId.get(entry.rowId);
        return row ? { rowId: entry.rowId, text: entry.text, row } : null;
      })
      .filter((c): c is { rowId: string; text: string; row: TableCellValue[] } => c !== null);
    // P0-12: locked chronicle rows/columns/cells are never queued for
    // background compression (baseline `blocked: 纪要已锁定` parity).
    const lockedBeforeQueue = this.collectLockedChronicleRowIds(catalog, after.sheetKey, after.targetCol);
    const candidates = lockedBeforeQueue.size > 0
      ? allCandidates.filter(c => !lockedBeforeQueue.has(c.rowId))
      : allCandidates;
    if (candidates.length === 0) return;

    const capturedChatId = this.host.getChatId();
    const capturedIsolation = this.settings.getActiveIsolationCode();
    const controller = new AbortController();
    this.activeCompressionAbort?.abort();
    this.activeCompressionAbort = controller;
    this.activeCompressionFloorIndex = floorIndex;
    const isCurrent = (): boolean =>
      !this.disposed
      && !controller.signal.aborted
      && this.epochGuard.isCurrent(capturedEpoch)
      && this.host.getChatId() === capturedChatId
      && this.settings.getActiveIsolationCode() === capturedIsolation;

    try {
      const currentTextByRowId: Record<string, string> = {};
      for (const entry of after.entries) {
        currentTextByRowId[entry.rowId] = entry.text;
      }
      // Widened local request: the shared contract omits `changedFrom` /
      // `currentTextByRowId`, the concrete domain honors both.
      const compressRequest: {
        entries: ChronicleEntryInput[];
        signal: AbortSignal;
        changedFrom?: readonly ChronicleEntryInput[];
        currentTextByRowId?: Readonly<Record<string, string>>;
      } = {
        entries: candidates.map(c => ({ rowId: c.rowId, text: c.text })),
        signal: controller.signal,
        ...(changedFrom ? { changedFrom } : {}),
        currentTextByRowId,
      };
      const res = await this.optimization.compressChronicleEntries(compressRequest);
      if (res.status !== 'ok' || res.outputs.length === 0) return;
      if (!isCurrent()) return;

      // Re-verify against the FRESH catalog right before write-back:
      // concurrent edits win and stale outputs are dropped. Write back ONLY
      // to the target chronicle column, preserving every other cell.
      const fresh = extractChronicleCompressionData(this.table.getCatalog()) ?? after;
      const freshCurrentTextByRowId: Record<string, string> = {};
      for (const entry of fresh.entries) {
        freshCurrentTextByRowId[entry.rowId] = entry.text;
      }
      const verified = selectVerifiedCompressionOutputs({
        entries: candidates.map(c => ({ rowId: c.rowId, text: c.text })),
        outputs: res.outputs,
        currentTextByRowId: freshCurrentTextByRowId,
      });
      const updates: { rowId: string; values: TableCellValue[] }[] = [];
      const appliedHashes: Array<{ rowId: string; hash: string }> = [];
      for (const out of verified) {
        const candidate = candidates.find(c => c.rowId === out.rowId);
        if (!candidate) continue;
        const baseRow = fresh.rowByRowId.get(out.rowId) ?? candidate.row;
        const nextRow = baseRow.slice();
        nextRow[after.targetCol] = out.compressedText;
        updates.push({ rowId: out.rowId, values: nextRow });
        appliedHashes.push({ rowId: out.rowId, hash: out.compressedText });
      }
      if (updates.length > 0) {
        if (!isCurrent()) return;
        // P0-12 re-verify: a lock taken while compression was in flight wins
        // over the compressed output — locked rows are never overwritten.
        const lockedAtWrite = this.collectLockedChronicleRowIds(
          this.table.getCatalog() ?? catalog,
          after.sheetKey,
          after.targetCol,
        );
        const writableUpdates = lockedAtWrite.size > 0
          ? updates.filter(u => !lockedAtWrite.has(u.rowId))
          : updates;
        const writableHashes = lockedAtWrite.size > 0
          ? appliedHashes.filter(a => !lockedAtWrite.has(a.rowId))
          : appliedHashes;
        if (writableUpdates.length === 0) return;
        await this.table.batchUpdateRows(after.sheetKey, writableUpdates, floorIndex);
        // Only record compressed hashes once the batch actually landed.
        for (const applied of writableHashes) {
          this.lastCompressedRowHashes.set(applied.rowId, applied.hash);
        }
        if (!isCurrent()) return;
        await this.refreshTargetWorldbook();
        if (!isCurrent()) return;
        // Auto-compression vector sync hook: keep the chronicle index in step.
        const activeChatId = this.host.getChatId();
        const updatedCatalog = this.table.getCatalog();
        if (
          activeChatId
          && updatedCatalog
          && (this.settings.getSnapshot().globalMeta.summaryVectorIndexModeGlobal || this.vector.getConfig().enabled)
        ) {
          await this.syncVectorChronicleIndex({
            chatId: activeChatId,
            isolationKey: capturedIsolation,
            catalog: updatedCatalog,
            signal: controller.signal,
          });
        }
      }
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] Background chronicle compression failed: ${errorMessage(error)}`);
    } finally {
      if (this.activeCompressionAbort === controller) {
        this.activeCompressionAbort = null;
        this.activeCompressionFloorIndex = null;
      }
      this.maybeRunDeferredEditedReload();
    }
  }

  private seedChronicleShadow(): void {
    try {
      this.chronicleShadow = {
        chatId: this.host.getChatId(),
        isolationKey: this.settings.getActiveIsolationCode(),
        entries: extractChronicleCompressionData(this.table.getCatalog())?.entries ?? [],
      };
    } catch {
      this.chronicleShadow = null;
    }
  }

  /**
   * P0-12: rowIds in `catalog`'s chronicle sheet whose target body column is
   * locked (row lock, column lock, or cell lock) for the current
   * chat/isolation scope. Locks live on the active profile
   * (`tableUpdateLocks`), keyed by `getLockScopeKey(chatId, isolationKey)`.
   */
  private collectLockedChronicleRowIds(
    catalog: TableCatalog,
    sheetKey: string,
    targetCol: number,
  ): ReadonlySet<string> {
    const locked = new Set<string>();
    try {
      const bucket = this.settings.getActiveProfile().tableUpdateLocks?.[
        getLockScopeKey(this.host.getChatId(), this.settings.getActiveIsolationCode())
      ]?.[sheetKey];
      if (!bucket) return locked;
      const sheetEntry = getSortedSheets(catalog).find(entry => entry.sheetKey === sheetKey);
      if (!sheetEntry) return locked;
      const resolved = resolveLockStateForSheet(bucket, sheetEntry.sheet);
      if (!resolved.hasAny) return locked;
      const headers = sheetEntry.sheet.content[0] ?? [];
      const colName = String(headers[targetCol] ?? '');
      if (colName && resolved.colNames.has(colName)) {
        for (const entry of extractChronicleCompressionData(catalog)?.entries ?? []) {
          locked.add(entry.rowId);
        }
        return locked;
      }
      for (const rowId of resolved.rowIds) {
        locked.add(rowId);
      }
      if (colName) {
        for (const [rowId, cellCol] of resolved.cells) {
          if (cellCol === colName) locked.add(rowId);
        }
      }
      return locked;
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] Failed to resolve chronicle locks: ${errorMessage(error)}`);
      return locked;
    }
  }

  /**
   * TB-01: post-fill hook for fills driven outside `runAutoFill` (manual fill
   * and catch-up). The table domain fires this synchronously inside
   * `runFillBatch`, so an in-flight auto-fill (`fillInFlight`) means
   * `runAutoFill` will queue compression itself — skip to avoid duplicates.
   * The shadow snapshot diffs against pre-fill chronicle entries so only
   * entries the fill actually added/changed are compressed.
   */
  private handleExternalFillRunEnded(): void {
    try {
      if (this.disposed || !this.running) return;
      if (this.fillInFlight) return;
      let tokenSavings: TokenSavingsSettings | undefined;
      try {
        tokenSavings = this.optimization.getTokenSavingsSettings();
      } catch {
        return;
      }
      if (!tokenSavings?.enabled || !tokenSavings.autoChronicle) return;
      const catalog = this.table.getCatalog();
      if (!catalog) return;
      const current = extractChronicleCompressionData(catalog);
      if (!current) return;
      const chatId = this.host.getChatId();
      const isolationKey = this.settings.getActiveIsolationCode();
      const changedFrom = this.chronicleShadow
        && this.chronicleShadow.chatId === chatId
        && this.chronicleShadow.isolationKey === isolationKey
        ? this.chronicleShadow.entries
        : current.entries;
      this.chronicleShadow = { chatId, isolationKey, entries: current.entries };
      let floorIndex = this.lastFilledFloorIndex;
      try {
        const chatNow = this.host.getChat();
        for (let i = chatNow.length - 1; i >= 0; i -= 1) {
          const msg = chatNow[i];
          if (msg && isAiFloor(msg)) {
            floorIndex = i;
            break;
          }
        }
      } catch {
        // Keep the lastFilledFloorIndex fallback.
      }
      void this.runBackgroundChronicleCompression(
        catalog,
        Math.max(0, floorIndex),
        this.epochGuard.current(),
        changedFrom,
      );
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] External fill-end compression hook failed: ${errorMessage(error)}`);
    }
  }

  /**
   * P0-13 plan scan (synchronous so the common no-graft mutation path gains
   * no extra await hops): when a deleted/swiped floor carried the sole
   * intact `snap` frame, the surviving `delta` frames can no longer replay
   * and the reload would wipe the table to empty. Returns the graft target
   * (latest surviving frame-bearing AI floor, falling back to the latest
   * frame floor, then the latest AI / non-user floor — baseline
   * checkpoint-delete-guard graft parity) or null when no graft is needed.
   */
  private findSnapGraftPlan(): { targetIndex: number; writeKey: string; seq: number } | null {
    try {
      if (this.disposed) return null;
      const chat = this.host.getChat();
      if (!Array.isArray(chat) || chat.length === 0) return null;
      const rawKey = this.settings.getActiveIsolationCode();
      const trimmedKey = typeof rawKey === 'string' ? rawKey.trim() : '';
      const candidateKeys = [...new Set([rawKey, trimmedKey])];

      let hasIntactSnap = false;
      let hasAnyFrame = false;
      let maxSeq = 0;
      let lastFrameIndex: number | null = null;
      let lastAiFrameIndex: number | null = null;
      let lastAiIndex: number | null = null;
      let lastNonUserIndex: number | null = null;
      const usedKeys = new Set<string>();

      for (let i = 0; i < chat.length; i += 1) {
        const message = chat[i];
        if (!message) continue;
        if (isAiFloor(message)) {
          lastAiIndex = i;
        } else if (message['is_user'] !== true) {
          lastNonUserIndex = i;
        }
        const envelope = isRecord(message[UDB_V3_MESSAGE_FIELD]) ? message[UDB_V3_MESSAGE_FIELD] : null;
        if (!envelope) continue;
        for (const key of candidateKeys) {
          if (!Object.prototype.hasOwnProperty.call(envelope, key)) continue;
          const frame = envelope[key];
          if (!isRecord(frame)) continue;
          hasAnyFrame = true;
          usedKeys.add(key);
          lastFrameIndex = i;
          if (isAiFloor(message)) lastAiFrameIndex = i;
          const seq = frame['seq'];
          if (typeof seq === 'number' && Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
          const compact = frame['catalog'];
          if (
            frame['v'] === UDB_V3_FORMAT_VERSION
            && frame['kind'] === 'snap'
            && typeof frame['seq'] === 'number'
            && Number.isFinite(frame['seq'])
            && typeof frame['createdAt'] === 'number'
            && Number.isFinite(frame['createdAt'])
            && typeof frame['source'] === 'string'
            && frame['source'].length > 0
            && isRecord(compact)
            && isRecord(compact['mate'])
            && Array.isArray(compact['sheets'])
          ) {
            hasIntactSnap = true;
          }
        }
      }

      if (hasIntactSnap || !hasAnyFrame) return null;
      if (!hasAnySheetRows(this.table.getCatalog())) return null;

      const targetIndex = lastAiFrameIndex ?? lastFrameIndex ?? lastAiIndex ?? lastNonUserIndex;
      if (targetIndex === null) return null;
      return {
        targetIndex,
        writeKey: usedKeys.has(trimmedKey) ? trimmedKey : rawKey,
        seq: maxSeq + 1,
      };
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] Snap checkpoint scan failed: ${errorMessage(error)}`);
      return null;
    }
  }

  /** P0-13: materialize the still-live catalog as a fresh snap frame at the planned floor. */
  private async applySnapGraftPlan(
    plan: { targetIndex: number; writeKey: string; seq: number },
    extraMeta: Record<string, unknown>,
  ): Promise<void> {
    try {
      if (this.disposed) return;
      const capturedEpoch = this.epochGuard.current();
      const capturedChatId = this.host.getChatId();
      const chat = this.host.getChat();
      const catalog = this.table.getCatalog();
      if (!Array.isArray(chat) || !catalog || !hasAnySheetRows(catalog)) return;
      if (plan.targetIndex < 0 || plan.targetIndex >= chat.length) return;
      if (this.disposed || !this.epochGuard.isCurrent(capturedEpoch) || this.host.getChatId() !== capturedChatId) {
        return;
      }

      const frame: UdbV3SnapshotFrame = {
        v: UDB_V3_FORMAT_VERSION,
        kind: 'snap',
        seq: plan.seq,
        createdAt: this.clock.now(),
        source: 'system',
        catalog: encodeCatalogCompact(catalog),
      };
      const nextChat = chat.map((message, index) => {
        if (index !== plan.targetIndex) return message;
        const envelope = isRecord(message[UDB_V3_MESSAGE_FIELD]) ? message[UDB_V3_MESSAGE_FIELD] : {};
        return { ...message, [UDB_V3_MESSAGE_FIELD]: { ...envelope, [plan.writeKey]: frame } };
      });
      await this.host.setChatMessages(nextChat, { refresh: 'affected' });
      extraMeta['checkpointGrafted'] = true;
      extraMeta['checkpointGraftFloor'] = plan.targetIndex;
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] Failed to materialize snap checkpoint after deletion: ${errorMessage(error)}`);
    }
  }

  async handleChatMutated(reason: 'deleted' | 'swiped' | 'edited', editedIndex?: number): Promise<void> {
    if (this.disposed) return;
    this.mutationScheduler.cancel();
    this.pendingMutationReason = null;
    this.pendingEditedIndex = undefined;

    const span = this.tracer.startSpan('event.chat_mutated', { reason });
    const extraMeta: Record<string, unknown> = {};

    try {
      // Editing an unrelated older floor must not kill an in-flight auto-fill
      // or background compression targeting a newer floor: defer the reload
      // (and its epoch advance) until that work has settled instead.
      if (
        reason === 'edited'
        && editedIndex !== undefined
        && !this.shouldAbortInFlightForEditedIndex(editedIndex)
        && this.hasInFlightFillOrCompression()
      ) {
        this.pendingDeferredEditedReload = true;
        this.pendingDeferredEditedIndex = editedIndex;
        extraMeta['deferredEditedReload'] = true;
        extraMeta['editedIndex'] = editedIndex;
        return;
      }
      this.pendingDeferredEditedReload = false;
      this.pendingDeferredEditedIndex = undefined;

      this.cancelPendingEnded();
      const shouldAbortInFlight = reason !== 'edited'
        || editedIndex === undefined
        || this.shouldAbortInFlightForEditedIndex(editedIndex);
      if (shouldAbortInFlight) {
        this.activeCompressionAbort?.abort();
        this.activeCompressionAbort = null;
        this.activeCompressionFloorIndex = null;
        this.abortActiveFill();
      }
      const nextEpoch = this.epochGuard.advance();
      extraMeta['epoch'] = nextEpoch;

      this.lastFilledFloorIndex = -1;
      this.lastAutoFillEchoFingerprint = null;
      this.sheetLastTrackedAiFloor.clear();
      this.processedFloors.clear();
      this.lastAiFloorSignature = null;
      this.pendingFillRerun = false;

      // P0-13: graft a materialized snap onto a surviving floor BEFORE the
      // reload when deletion/swipe destroyed the sole intact snapshot. The
      // plan scan is synchronous, so mutations needing no graft keep the
      // exact pre-fix microtask timing of the reload chain.
      if (reason === 'deleted' || reason === 'swiped') {
        const graftPlan = this.findSnapGraftPlan();
        if (graftPlan) {
          await this.applySnapGraftPlan(graftPlan, extraMeta);
        }
      }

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
      this.seedChronicleShadow();

      if (!this.disposed && this.epochGuard.isCurrent(nextEpoch)) {
        await this.refreshTargetWorldbook();
      }

      // Deleted/swiped floors must not leave stale chronicle vectors behind:
      // after the rollback reload, flush the vector index for the reloaded
      // catalog (best-effort and non-blocking, mirroring the baseline dirty
      // flush queue; failures are logged and never fail the mutation).
      if (
        (reason === 'deleted' || reason === 'swiped')
        && !this.disposed
        && this.epochGuard.isCurrent(nextEpoch)
        && !isFlightModeActive(this.table)
      ) {
        try {
          const vectorEnabled = this.settings.getSnapshot().globalMeta.summaryVectorIndexModeGlobal === true
            || this.vector.getConfig().enabled === true;
          const chatId = this.host.getChatId();
          const isolationKey = this.settings.getActiveIsolationCode();
          const catalog = this.table.getCatalog();
          if (vectorEnabled && chatId && catalog && typeof this.vector.syncChronicleIndex === 'function') {
            extraMeta['vectorSyncQueued'] = true;
            void (async (): Promise<void> => {
              try {
                if (this.disposed || !this.epochGuard.isCurrent(nextEpoch)) return;
                await this.syncVectorChronicleIndex({ chatId, isolationKey, catalog });
              } catch (error: unknown) {
                this.logger.warn(`[HostEventRouter] Vector index sync after ${reason} failed: ${errorMessage(error)}`);
              }
            })();
          }
        } catch (error: unknown) {
          this.logger.warn(`[HostEventRouter] Vector index sync after ${reason} failed: ${errorMessage(error)}`);
        }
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
      this.invalidateBlockedWorldbookEntryTexts();
      return;
    }
    if (catalog) {
      await this.worldbook.syncCatalogToWorldbook(catalog, targetBook, {
        isolationKey,
        ...(options?.suppressInGreeting !== undefined ? { suppressInGreeting: options.suppressInGreeting } : {}),
      });
      this.invalidateBlockedWorldbookEntryTexts();
    }
  }

  private handleGenerationStarted(type?: unknown, options?: unknown, dryRun?: unknown): void {
    if (this.disposed) return;
    const isDryRun = isDryRunFlag(type, options, dryRun);
    // Dry-run generations never emit GENERATION_ENDED (no stop button is shown):
    // pushing them would poison FIFO pairing and swallow the next real ENDED.
    if (isDryRun) return;

    const genType = extractGenerationType(type, options);
    const quietLike = isQuietLikeGeneration(type, options);
    const isForeground = !quietLike && genType !== 'quiet' && genType !== 'impersonate';

    this.generationSeqCounter += 1;
    const seq = this.generationSeqCounter;
    if (isForeground) {
      this.foregroundGenerationSeq = seq;
      // A new foreground generation supersedes any still-unclosed foreground
      // context (host runs one foreground generation at a time) and cancels a
      // pending ended chain from the previous generation.
      this.cancelPendingEnded();
      for (let i = this.activeGenerations.length - 1; i >= 0; i -= 1) {
        const entry = this.activeGenerations[i];
        if (entry && entry.type !== 'quiet' && entry.type !== 'impersonate') {
          this.activeGenerations.splice(i, 1);
        }
      }
    }

    let aiFloorCountAtStart: number | undefined;
    let preAiSignature: string | null = null;
    try {
      const chat = this.host.getChat();
      aiFloorCountAtStart = countAiFloors(chat);
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        const msg = chat[i];
        if (msg && isMaterializedAiMessage(msg)) {
          preAiSignature = buildAiFloorSignature(i, msg.mes);
          break;
        }
      }
    } catch {
      // Signature evidence is optional; pairing still works without it.
    }

    if (this.activeGenerations.length >= MAX_ACTIVE_GENERATIONS) {
      this.activeGenerations.shift();
    }
    this.activeGenerations.push({
      type: genType,
      dryRun: false,
      startedAt: this.clock.now(),
      seq,
      ...(aiFloorCountAtStart !== undefined ? { aiFloorCountAtStart } : {}),
      preAiSignature,
    });

    this.wasStoppedByUser = false;
    if (isForeground) {
      this.regenerateAwaitingDeletion = genType === 'regenerate';
    }
    this.continuationBridge?.onGenerationStarted({
      chatId: this.host.getChatId() ?? undefined,
      quietLike,
      dryRun: false,
      generationSeq: seq,
      automaticTrigger: genType === 'regenerate' || genType === 'agent_resume',
    });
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
    this.regenerateAwaitingDeletion = false;
    // Wake a debounced ENDED immediately so its post-stop recheck can drop the
    // half-finished reply before any optimization/fill work starts.
    this.cancelPendingEnded();
    this.activePreGenAbort?.abort();
    this.activeCompressionAbort?.abort();
    this.activeCompressionAbort = null;
    this.activeCompressionFloorIndex = null;
    if (typeof this.mvuGate?.cancelPendingWait === 'function') {
      this.mvuGate.cancelPendingWait('invalidated');
    }
    this.completionCompat?.clearTurnInjections();
    this.plot.abortActiveRun();
    this.optimization.cancelContentOptimization?.('generation_stopped');
    this.abortActiveFill();
    void this.restoreActiveGreenlights();
    void this.continuationBridge?.onGenerationStopped({
      chatId: this.host.getChatId() ?? undefined,
      generationSeq: this.foregroundGenerationSeq,
    });
  }

  /**
   * Latest `vectorMirror` frame ref for `isolationKey` in the host chat
   * (PW-24): scans floors newest-first for a `udb_v3` envelope entry carrying
   * a `vectorMirror`, so crossfire search/sync can recover the migrated
   * external snapshot when the local index is absent.
   */
  private findLatestVectorMirrorRef(isolationKey: string): UdbV3VectorMirrorRef | null {
    try {
      if (this.disposed) return null;
      const chat = this.host.getChat();
      if (!Array.isArray(chat) || chat.length === 0) return null;
      const rawKey = String(isolationKey ?? '');
      const candidateKeys = [...new Set([rawKey, rawKey.trim()])];
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        const message = chat[i];
        if (!message) continue;
        const envelope = isRecord(message[UDB_V3_MESSAGE_FIELD]) ? message[UDB_V3_MESSAGE_FIELD] : null;
        if (!envelope) continue;
        for (const key of candidateKeys) {
          if (!Object.prototype.hasOwnProperty.call(envelope, key)) continue;
          const frame = envelope[key];
          if (!isRecord(frame)) continue;
          const mirrorRef = readVectorMirrorRef(frame['vectorMirror']);
          if (mirrorRef) return mirrorRef;
        }
      }
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] Latest vectorMirror scan failed: ${errorMessage(error)}`);
    }
    return null;
  }

  /** Syncs the chronicle index, recovering from the latest frame mirror when the local index is absent (PW-24). */
  private async syncVectorChronicleIndex(options: {
    readonly chatId: string;
    readonly isolationKey: string;
    readonly catalog: TableCatalog;
    readonly signal?: AbortSignal;
  }): Promise<VectorSyncResult> {
    const vectorMirror = this.findLatestVectorMirrorRef(options.isolationKey);
    return (this.vector as IVectorDomain & VectorSyncWithW10Options).syncChronicleIndex({
      chatId: options.chatId,
      isolationKey: options.isolationKey,
      catalog: options.catalog,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(vectorMirror ? { vectorMirror } : {}),
    });
  }

  /**
   * Enumerates surviving chat names via an optional host duck-typed method
   * (PR-13). Returns a normalized set when enumeration succeeded, `null`
   * when a method existed but failed/returned nothing usable (fail-safe:
   * skip deletion), and `undefined` when the host offers no enumeration
   * (proceed with the current-chat guard only — the only option this
   * gateway surface provides).
   */
  private async enumerateSurvivingChatNames(): Promise<Set<string> | null | undefined> {
    const hostRecord = this.host as unknown as Record<string, unknown>;
    const candidates = [
      'listChatNames',
      'listAllChatNames',
      'getChatNames',
      'listAllHostChatNames',
      'getAllChatNames',
      'listChats',
    ] as const;
    for (const name of candidates) {
      const fn: unknown = hostRecord[name];
      if (typeof fn !== 'function') continue;
      try {
        const result: unknown = await (fn as (this: unknown) => unknown).call(this.host);
        if (result === null || result === undefined) return null;
        const items: readonly unknown[] | null = Array.isArray(result)
          ? result
          : result instanceof Set
            ? Array.from(result)
            : null;
        if (!items) return null;
        const names = new Set<string>();
        for (const item of items) {
          if (typeof item === 'string') {
            names.add(normalizeVectorDeletedChatKey(item));
          } else if (isRecord(item)) {
            const raw = item['name'] ?? item['chatId'] ?? item['id'] ?? item['fileName'];
            if (typeof raw === 'string') names.add(normalizeVectorDeletedChatKey(raw));
          }
        }
        return names;
      } catch (error: unknown) {
        this.logger.warn(`[HostEventRouter] Surviving-chat enumeration via ${name} failed: ${errorMessage(error)}`);
        return null;
      }
    }
    return undefined;
  }

  private async handleChatDeleted(deletedChatId?: string): Promise<void> {
    if (this.disposed || !deletedChatId) return;
    const span = this.tracer.startSpan('event.chat_deleted', { chatId: deletedChatId });
    const isolationKey = this.settings.getActiveIsolationCode();
    // PR-13 (baseline `cleanupSummaryVectorIndexForDeletedChat_ACU`): normalize
    // the chat name (strip path + `.jsonl`), never delete the CURRENT chat's
    // index, never delete when a same-name chat survives under another
    // character, and clean ALL isolation slots + hot cache for the chat.
    const chatKey = normalizeVectorDeletedChatKey(deletedChatId);
    if (!chatKey) {
      span.end({ ok: true, skippedReason: 'empty_chat_name' });
      return;
    }
    const currentChatKey = normalizeVectorDeletedChatKey(this.host.getChatId());
    if (chatKey === currentChatKey) {
      this.logger.warn(`[HostEventRouter] Chat-deletion vector GC skipped: target is the current chat "${chatKey}"`);
      span.end({ ok: true, skippedReason: 'target_is_current_chat', chatKey });
      return;
    }
    const survivingNames = await this.enumerateSurvivingChatNames();
    if (survivingNames === null) {
      // Enumeration was offered but incomplete: fail-safe, keep the index.
      this.logger.warn('[HostEventRouter] Chat-deletion vector GC skipped: surviving-chat enumeration unavailable (fail-safe)');
      span.end({ ok: true, skippedReason: 'chat_enumeration_unavailable', chatKey });
      return;
    }
    if (survivingNames?.has(chatKey)) {
      this.logger.warn(`[HostEventRouter] Chat-deletion vector GC skipped: a same-name chat survives "${chatKey}"`);
      span.end({ ok: true, skippedReason: 'same_name_chat_alive', chatKey });
      return;
    }

    let knownIsolationKeys: string[] = [isolationKey];
    try {
      knownIsolationKeys = collectKnownIsolationKeys(this.settings.getSnapshot());
    } catch {
      // Snapshot unreadable: active isolation remains the fallback slot.
    }

    const attemptDelete = async (): Promise<boolean> => {
      const deleter = (this.vector as IVectorDomain & Partial<VectorChatIndexDeleter>).deleteChatIndexEverywhere;
      if (typeof deleter === 'function') {
        return await deleter.call(this.vector, chatKey, knownIsolationKeys);
      }
      let allOk = true;
      for (const key of knownIsolationKeys) {
        if (typeof this.vector.deleteScopeIndex === 'function') {
          const deleted = await this.vector.deleteScopeIndex(chatKey, key);
          if (deleted === false) allOk = false;
        } else {
          this.vector.clearScopeCache(chatKey, key);
        }
      }
      return allOk;
    };
    try {
      clearPlotDraft({
        host: this.host,
        chatId: deletedChatId,
        isolationKey,
      });
      this.continuationBridge?.invalidateChat(deletedChatId);
      const deleted = await attemptDelete();
      if (deleted === false) {
        throw new Error('deleteScopeIndex returned false');
      }
      span.end({ ok: true, isolationKey, chatKey, isolationKeys: knownIsolationKeys.length });
    } catch (error: unknown) {
      this.logger.warn(`[HostEventRouter] deleteScopeIndex failed for "${deletedChatId}": ${errorMessage(error)}; scheduling one delayed retry`);
      span.end({ ok: false, error: errorMessage(error) });
      // One delayed retry (host deletion state may not have converged yet).
      void (async (): Promise<void> => {
        try {
          await this.sleep(5_000);
          if (this.disposed) return;
          await attemptDelete();
        } catch (retryError: unknown) {
          this.logger.warn(`[HostEventRouter] deleteScopeIndex retry failed for "${deletedChatId}": ${errorMessage(retryError)}`);
        }
      })();
    }
  }

  private scheduleChatMutation(reason: 'deleted' | 'swiped' | 'edited', editedIndex?: number): void {
    if (this.disposed) return;
    this.cancelPendingEnded();
    // Sticky 'deleted' priority: never overwritten by subsequent 'swiped' or 'edited'.
    if (this.pendingMutationReason !== 'deleted') {
      this.pendingMutationReason = reason;
      this.pendingEditedIndex = reason === 'edited' ? editedIndex : undefined;
    }
    this.mutationScheduler.schedule();
  }

  private abortActiveFill(): void {
    if (this.activeFillAbort) {
      this.activeFillAbort.abort();
      this.activeFillAbort = null;
      this.activeFillFloorIndex = null;
    }
  }

  private hasInFlightFillOrCompression(): boolean {
    return this.fillInFlight || this.activeFillAbort !== null || this.activeCompressionAbort !== null;
  }

  private getLatestAiFloorIndex(): number {
    try {
      const chat = this.host.getChat();
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        const msg = chat[i];
        if (msg && isAiFloor(msg)) return i;
      }
    } catch {
      return -1;
    }
    return -1;
  }

  private shouldAbortInFlightForEditedIndex(editedIndex: number): boolean {
    if (editedIndex >= this.getLatestAiFloorIndex()) return true;
    if (this.activeFillFloorIndex !== null && editedIndex >= this.activeFillFloorIndex) return true;
    if (this.activeCompressionFloorIndex !== null && editedIndex >= this.activeCompressionFloorIndex) return true;
    return false;
  }

  private maybeRunDeferredEditedReload(): void {
    if (this.disposed || !this.pendingDeferredEditedReload) return;
    if (this.hasInFlightFillOrCompression() || this.pendingFillRerun) return;
    const editedIndex = this.pendingDeferredEditedIndex;
    this.pendingDeferredEditedReload = false;
    this.pendingDeferredEditedIndex = undefined;
    this.scheduleChatMutation('edited', editedIndex);
  }

  private async waitForLatestAiFloor(
    capturedEpoch: EpochToken,
  ): Promise<{ chat: ChatMessageRecord[]; floorIndex: number; message: ChatMessageRecord & { mes: string } } | null> {
    for (let attempt = 0; attempt <= this.materializationRetries; attempt += 1) {
      if (this.disposed || !this.epochGuard.isCurrent(capturedEpoch)) {
        return null;
      }

      const chat = this.host.getChat();
      // Scan from the tail, skipping trailing system/tool floors the host may
      // append after generation (TT 2.3+ `{role:'tool'}`), to find this turn's
      // latest materialized AI floor.
      for (let floorIndex = chat.length - 1; floorIndex >= 0; floorIndex -= 1) {
        const candidate = chat[floorIndex];
        if (isMaterializedAiMessage(candidate)) {
          return { chat, floorIndex, message: candidate };
        }
        // Only trailing non-AI floors may be skipped; stop at the first user
        // floor (the AI reply for this turn has not materialized yet).
        if (candidate && candidate.is_user === true) break;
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
