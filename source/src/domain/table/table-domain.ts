/**
 * domain/table/table-domain.ts — Core `TableDomainService` implementing `ITableDomain`.
 *
 * Manages per-session SQLite hydration, read-only SQL gating, epoch-guarded
 * serialized mutations, identity lock enforcement, summary index sequencing,
 * AI fill orchestration, and canonical `udb_v3` persistence.
 *
 * Zero global mutable singletons, zero side-effect imports, zero legacy imports.
 */

import { isAiFloor } from '../../core/ai-floor';
import {
  EpochGuard,
  KeyedAsyncQueue,
  mapWithBoundedConcurrency,
  StaleEpochError,
} from '../../core/concurrency';
import {
  NOOP_LOGGER,
  SYSTEM_CLOCK,
  type ChatMessageRecord,
  type Clock,
  type EpochToken,
  type IHostGateway,
  type ISqliteEngine,
  type Logger,
  type QueryResult,
  type SqlCellValue,
} from '../../core/contracts';
import {
  canonicalizeDisplayName,
  resolvePhysicalTableNames,
} from '../../core/sheet-identity';
import { normalizeSqlStructure, splitSqlStatements } from '../../core/sql-normalizer';
import {
  createEmptySheet,
  getSortedSheets,
  isSheetKey,
  type TableCatalog,
  type TableCellValue,
  type TableRow,
  type TableSheet,
} from '../../core/table-model';
import type { UnifiedChatPersistence } from '../../infra/migration/unified-chat-loader';
import { UdbChatMetaStore } from '../../infra/persistence/chat-meta-store';
import {
  applyDeltaToCatalog,
  canonicalEqual,
  computeCatalogDelta,
  decodeCatalogCompact,
  deepCloneValue,
  encodeCatalogCompact,
  isPlainObject,
} from '../../infra/persistence/codec';
import {
  UDB_V3_CHAT_META_FIELD,
  UDB_V3_FORMAT_VERSION,
  UDB_V3_MESSAGE_FIELD,
  type CommitFrameResult,
  type UdbV3ChatMeta,
  type UdbV3ChatSheetGuide,
  type UdbV3CompactCatalog,
  type UdbV3CompactSheet,
  type UdbV3DeltaPayload,
  type UdbV3MessageEnvelope,
  type UdbV3MutationSource,
  type UdbV3SlotFrame,
} from '../../infra/persistence/types';
import {
  extractCatalogFromSqlite,
  hydrateCatalogToSqlite,
} from '../../infra/sqlite/schema-hydrator';
import type {
  AiChatMessage,
  AiCompletionResult,
  AiToolCall,
  FillGroupPlan,
  IAiGateway,
  ISettingsDomain,
  ITableDomain,
  RevertedLockItem,
  TableFillStartEvent,
  TableLockBucket,
  TableSessionState,
  TableSqlApplyResult,
  TableUpdateEvent,
} from '../contracts';
import type { IWorldbookDomain, WorldbookReadConfig, WorldbookSourceMode } from '../m4-contracts';
import {
  buildFillGroupPlans,
  getAiMessageIndices,
  getMessageIndexAtAiFloorCount,
  resolveEffectiveAiFloorCount,
  resolveSheetSkipFloors,
} from './fill-planner';
import {
  buildTableFillMessages,
  parseBoundaryRulePairs,
  parseCharCardPrompt,
} from './fill-prompt-builder';
import {
  buildFlightModeBigSummarySheet,
  buildLightweightFlightTemplateArchive,
  canEnableFlightMode,
  createDisabledFlightModeState,
  filterFlightModeHiddenRows,
  findChronicleSheetKey,
  findNonFlightBigSummarySheet,
  fingerprintExpectedEnabledFlightTemplate,
  fingerprintFlightTemplateDefinitions,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME,
  FLIGHT_MODE_META_FIELD,
  getHiddenChronicleRowIdsAfterBigSummaryInsert,
  hasFlightBigSummaryKeyCollision,
  normalizeFlightModeState,
  parseLegacyFlightTemplateCatalog,
  type FlightModeState,
  type FlightModeTransitionResult,
} from './flight-mode';
import { cloneCatalogPreservingExtras, cloneSheetPreservingExtras } from './sheet-extras';
import {
  buildTableFillNativeTools,
  extractTableEditBlocks,
  extractTableEditBlocksFromNativeToolCalls,
  formatTableFillToolResponse,
  isTableFillDoneArguments,
  parseTableFillToolArguments,
  TABLE_FILL_DONE_TOOL_NAME,
  TABLE_SQL_TOOL_NAME,
  validateSqlTargetTables,
  type NativeToolCallLike,
  type ParsedDslCommand,
} from './sql-response-parser';
import {
  applySummaryIndexSequence,
  getSummaryIndexColumnIndex,
  isSummaryOrChronicleSheet,
  repairCatalogIntegrity,
} from './summary-timeline';
import {
  enforceLocksOnCatalogDiff,
  getLockScopeKey,
  isLockBucketEmpty,
  normalizeLockBucket,
} from './table-lock-manager';

export class TableRuntimeNotReadyError extends Error {
  constructor(message = 'Table SQLite runtime is not ready. Call loadChatSession() first.') {
    super(message);
    this.name = 'TableRuntimeNotReadyError';
  }
}

export class TableMutationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TableMutationError';
  }
}

export interface TableDomainServiceOptions {
  readonly host: IHostGateway;
  readonly persistence: UnifiedChatPersistence;
  readonly sqliteEngine: ISqliteEngine;
  readonly settings?: ISettingsDomain;
  readonly aiGateway?: IAiGateway;
  readonly worldbook?: IWorldbookDomain;
  readonly getLastPlotHistory?: () => string;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

export interface FillBatchWaveContext {
  readonly waveIndex: number;
  /** Inclusive message-index window of this wave's AI floors (backlog chunk). */
  readonly minContextMessageIndex: number;
  readonly maxContextMessageIndex: number;
  /** AI-floor ordinal (1-based count) this wave fills through, after success. */
  readonly filledThroughAiFloorCount: number;
}

export interface RunFillBatchRequest {
  readonly mode?: 'auto' | 'manual' | 'group' | 'catch_up';
  readonly targetSheetKeys?: readonly string[];
  readonly groups?: readonly FillGroupPlan[];
  readonly messageIndex?: number;
  readonly source?: UdbV3MutationSource;
  readonly signal?: AbortSignal;
  /**
   * Custom message builder (legacy Wave-3/4 compat). Receives the wave
   * context as a third argument; when omitted, the unified
   * `buildFillMessages` pipeline (flight projection, template vars, persona,
   * `$6`/`$9`, legacy extract/exclude tags) is used for every wave.
   */
  readonly buildMessages?: (
    group: FillGroupPlan,
    catalog: TableCatalog,
    wave: FillBatchWaveContext,
  ) => readonly AiChatMessage[] | Promise<readonly AiChatMessage[]>;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly presetId?: string;
  readonly maxConcurrentGroups?: number;
  readonly maxRetries?: number;
  /**
   * AI-33: delay between retryable fill attempts (master: 5000ms, abortable).
   * Pass `0` in tests / fast paths; overridable per call or via the
   * `tableFillRetryDelayMs` profile section.
   */
  readonly retryDelayMs?: number;
  /** Injectable sleeper for the retry delay (tests stay fast/offline). */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly discardUnauthorizedTableEdits?: boolean;
  readonly minResponseLength?: number;
  /** Manual extra hint (`$8`) forwarded to the unified message builder. */
  readonly extraHint?: string;
  /** Context-depth override forwarded to the unified message builder. */
  readonly contextDepth?: number;
  /** Forces streaming on/off; streaming disables native-tool mounting (legacy gate). */
  readonly stream?: boolean;
  /** Overrides the `tableFillNativeToolsEnabled` profile section. */
  readonly nativeToolsEnabled?: boolean;
  /**
   * Auto-mode `skipFloors` override. When omitted in auto mode, the maximum
   * per-sheet skip among the group's sheets is used; skipped trailing AI
   * floors are excluded from every wave window.
   */
  readonly skipFloors?: number;
  /**
   * Per-sheet last-tracked AI-floor counts. When supplied (auto mode), the
   * fill walks the full unfilled backlog in `batchSize` waves instead of
   * only the latest context window. Sheets missing from the map start at 0.
   */
  readonly sheetLastTrackedAiFloorMap?: Readonly<Record<string, number>>;
}

/**
 * Options for the unified fill-message pipeline (`buildFillMessages`).
 * Manual fill / catch-up callers SHOULD use this instead of hand-assembling
 * prompts so persona, `$6` plot history, `$9` non-DB worldbook, physical
 * table names, legacy extract/exclude tag rules, flight-mode hidden rows,
 * and `core/template-vars` evaluation behave identically to auto-fill.
 */
export interface BuildFillMessagesOptions {
  readonly extraHint?: string;
  readonly contextDepth?: number;
  readonly maxContextMessageIndex?: number;
  readonly minContextMessageIndex?: number;
  readonly nativeToolsEnabled?: boolean;
  readonly seedContent?: string;
  /** Pre-collected worldbook texts; when both are provided, collection is skipped. */
  readonly worldbookText?: string;
  readonly nonDbWorldbookText?: string;
  readonly charCardPromptOverride?: unknown;
}

interface WorldbookCollectCacheEntry {
  readonly worldbookText: string;
  readonly nonDbWorldbookText: string;
}

type WorldbookCollectCache = Map<string, Promise<WorldbookCollectCacheEntry>>;

export interface BatchRowUpdateItem {
  readonly rowId: string;
  readonly values: readonly TableCellValue[];
}

/**
 * Result of `batchUpdateRows` (P0-12): the underlying commit frame plus
 * lock accounting. Locked rows/columns/cells are NEVER overwritten — the
 * affected updates are skipped (original values kept) and reported here so
 * chronicle compression (auto/manual) cannot silently clobber locked data.
 */
export interface BatchUpdateRowsResult extends CommitFrameResult {
  /** Row ids whose updates were actually applied. */
  readonly updatedRowIds: readonly string[];
  /** Row ids that had ANY lock intervention (fully or partially skipped). */
  readonly lockedRowIds: readonly string[];
  /** Row ids skipped entirely (row lock, or every cell locked). */
  readonly skippedRowIds: readonly string[];
  /** Number of locked cells/columns/rows blocked. */
  readonly lockedViolationsBlocked: number;
  readonly revertedLockItems: readonly RevertedLockItem[];
}

export interface PruneFramesResult {
  readonly prunedCount: number;
  readonly promotedBoundaryIndex: number | null;
  /** Buffer layers applied by the retain gate (legacy: 20, unless forced). */
  readonly bufferLayers?: number;
}

export const RETAIN_RECENT_CHECKPOINT_BUFFER_LAYERS = 20;

export interface PruneFramesOptions {
  /** Override the legacy 20-layer buffer between boundary rotations. */
  readonly bufferLayers?: number;
  /** Bypass the buffer gate (explicit/manual cleanup). */
  readonly force?: boolean;
}

const MISSING_TABLE_EDIT_ERROR = 'AI响应中未找到完整有效的 <tableEdit> 标签';
const DEFAULT_TABLE_MAX_RETRIES = 3;
/** Master orchestrator retry wait between model-error attempts (AI-33). */
export const DEFAULT_TABLE_FILL_RETRY_DELAY_MS = 5000;
const MAX_RETRY_HISTORY_RESPONSE_CHARS = 8000;

export type TableFillErrorCategory = 'model' | 'infrastructure' | 'abort';

function readNumericStatusCandidate(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^\d{3}$/.test(value.trim())) return Number.parseInt(value.trim(), 10);
  return null;
}

function extractHttpStatusFromError(error: unknown): number | null {
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    for (const key of ['status', 'statusCode', 'httpStatus', 'code']) {
      const candidate = readNumericStatusCandidate(record[key]);
      if (candidate !== null && candidate >= 100 && candidate <= 599) return candidate;
    }
    const response = record['response'];
    if (response && typeof response === 'object') {
      const fromResponse = readNumericStatusCandidate((response as Record<string, unknown>)['status']);
      if (fromResponse !== null && fromResponse >= 100 && fromResponse <= 599) return fromResponse;
    }
  }
  const message = toErrorMessage(error);
  const httpMatch = /\bHTTP(?:\/[\d.]+)?\s*(\d{3})\b/i.exec(message)
    ?? /\bstatus(?:\s*code)?\s*[:=]?\s*(\d{3})\b/i.exec(message);
  if (httpMatch) return Number.parseInt(httpMatch[1]!, 10);
  const bareMatch = /\b(401|403|404|408|409|422|429|500|502|503|504)\b/.exec(message);
  return bareMatch ? Number.parseInt(bareMatch[1]!, 10) : null;
}

const NETWORK_ERROR_PATTERN = /fetch failed|network|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|connection (?:reset|refused|closed|error)|DNS|request timed out|timed?\s*out/i;

/**
 * AI-33 retry classification (master `update-orchestrator.ts`): only
 * MODEL-output failures (missing/invalid `<tableEdit>`, SQL parse/apply
 * errors, retryable response errors) are retried with the previous raw
 * reply fed back. Infrastructure failures — HTTP errors (401/403/404/5xx…)
 * and network errors thrown by the gateway — fail IMMEDIATELY instead of
 * hammering retries. Generic gateway throws without model markers are
 * infrastructure, matching master's category default.
 */
export function classifyTableFillError(error: unknown): TableFillErrorCategory {
  if (error instanceof Error && error.name === 'AbortError') return 'abort';
  // HTTP/transport failures are infrastructure at the TABLE layer even when
  // the gateway flagged them retryable — the gateway already exhausted its
  // own transport retries before throwing (master category default).
  if (extractHttpStatusFromError(error) !== null) return 'infrastructure';
  const message = toErrorMessage(error);
  if (NETWORK_ERROR_PATTERN.test(message)) return 'infrastructure';
  if (error instanceof TypeError && /fetch|network/i.test(message)) return 'infrastructure';
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    // Master `RetryableAiResponseError_ACU` / explicitly-flagged retryable
    // model errors stay retryable, as do errors carrying the raw assistant
    // reply for repair feedback.
    if (record['retryable'] === true) return 'model';
    if (typeof record['rawResponse'] === 'string' && record['rawResponse'].length > 0) return 'model';
    if (error instanceof Error && /RetryableAiResponse/i.test(error.name)) return 'model';
  }
  return 'infrastructure';
}

/** True when a gateway/transport error must fail the fill without retrying. */
export function isNonRetryableTableFillError(error: unknown): boolean {
  return classifyTableFillError(error) === 'infrastructure';
}

/** Abortable timer used between retryable fill attempts (AI-33). */
export function defaultTableFillRetrySleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('AbortError: fill retry delay aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('AbortError: fill retry delay aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface RunFillBatchResult {
  readonly ok: boolean;
  readonly epoch: EpochToken;
  readonly groupsProcessed: number;
  readonly results: readonly TableSqlApplyResult[];
  /** True when the batch stopped because the caller aborted (not an AI/SQL failure). */
  readonly aborted?: boolean;
  /**
   * Skip-adjusted AI-floor count each target sheet was filled through.
   * Host schedulers must persist THIS (not the raw total) as the tracked
   * watermark, or skipped floors would be permanently marked filled.
   */
  readonly filledThroughAiFloorCountBySheet?: Readonly<Record<string, number>>;
  /** Effective (skip-adjusted) AI-floor ceiling used for this batch, per sheet. */
  readonly effectiveAiFloorCountBySheet?: Readonly<Record<string, number>>;
}

export interface RepairCatalogResult {
  readonly repairs: readonly string[];
  readonly commitResult?: CommitFrameResult;
}

export interface DeleteFloorRangeResult {
  readonly ok: boolean;
  readonly removedFrames: number;
  readonly modifiedFrames: number;
  readonly changedSheetKeys: readonly string[];
  readonly catalog: TableCatalog | null;
}

export interface PurgeChatDataResult {
  readonly ok: boolean;
  readonly clearedFrames: number;
  readonly clearedMeta: boolean;
  readonly persisted: boolean;
}

export interface ApplyTemplateCatalogOptions {
  readonly preserveExistingRows?: boolean;
  readonly messageIndex?: number;
}

export interface ApplyTemplateCatalogResult {
  readonly ok: boolean;
  readonly addedSheets: readonly string[];
  readonly updatedSheets: readonly string[];
  readonly preservedRowCount: number;
  readonly commitResult: CommitFrameResult;
  /** Previous sheets not matched by the new template (kept as dormant snapshots). */
  readonly dormantSheetKeys: readonly string[];
  /** Alias of `dormantSheetKeys` (dropped from the live catalog). */
  readonly droppedSheetKeys: readonly string[];
  /** Old columns preserved as hidden tail columns on matched sheets. */
  readonly hiddenTailColumns: readonly { readonly sheetKey: string; readonly columnName: string }[];
  /** Whether a history archive entry was written to chat meta (`templateArchives`). */
  readonly archivedPreviousCatalog: boolean;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function createDefaultEmptyCatalog(): TableCatalog {
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: {
          position: 'at_depth_as_system',
          depth: 2,
          order: 10000,
        },
        wrapperPlacement: {
          position: 'at_depth_as_system',
          depth: 2,
          order: 10000,
        },
      },
    },
  };
}

function getSheetFromCatalog(catalog: TableCatalog, sheetKey: string): TableSheet | null {
  if (!isSheetKey(sheetKey)) return null;
  const entry = catalog[sheetKey];
  if (entry && typeof entry === 'object' && 'content' in entry) {
    return entry as TableSheet;
  }
  return null;
}

function normalizeRowId(raw: TableCellValue | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const id = String(raw).trim();
  return id.length > 0 ? id : null;
}

function allocateNextRowId(sheet: TableSheet): number {
  let maxId = 0;
  for (let r = 1; r < sheet.content.length; r += 1) {
    const raw = sheet.content[r]?.[0];
    if (typeof raw === 'number' && Number.isInteger(raw) && raw > maxId) {
      maxId = raw;
    } else if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      const parsed = Number.parseInt(raw.trim(), 10);
      if (parsed > maxId) maxId = parsed;
    }
  }
  return maxId + 1;
}

function computeChangedSheetKeys(
  previous: TableCatalog | null,
  next: TableCatalog,
): string[] {
  if (!previous) {
    return getSortedSheets(next).map(entry => entry.sheetKey);
  }
  const diff = computeCatalogDelta(previous, next);
  if (diff.status === 'noop') {
    return [];
  }
  if (diff.status === 'delta' || diff.status === 'requires_snapshot') {
    return diff.changedSheetKeys.slice();
  }
  // Defensive fallback
  const keys = new Set<string>();
  for (const key of Object.keys(previous)) {
    if (isSheetKey(key)) keys.add(key);
  }
  for (const key of Object.keys(next)) {
    if (isSheetKey(key)) keys.add(key);
  }
  const changed: string[] = [];
  for (const key of Array.from(keys).sort()) {
    if (!canonicalEqual(previous[key], next[key])) {
      changed.push(key);
    }
  }
  return changed;
}

function buildAiFloorIndexMap(chat: readonly ChatMessageRecord[]): Map<number, number> {
  const map = new Map<number, number>();
  let aiFloor = 0;
  for (let i = 0; i < chat.length; i += 1) {
    if (isAiFloor(chat[i])) {
      aiFloor += 1;
      map.set(i, aiFloor);
    }
  }
  return map;
}

function getMessageEnvelope(message: ChatMessageRecord | undefined): UdbV3MessageEnvelope | null {
  if (!message || typeof message !== 'object') return null;
  const raw = message[UDB_V3_MESSAGE_FIELD];
  return isPlainObject(raw) ? (raw as UdbV3MessageEnvelope) : null;
}

function isEmptyDeltaPayload(delta: UdbV3DeltaPayload): boolean {
  const hasSheets = Array.isArray(delta.sheets) && delta.sheets.length > 0;
  const hasAdded = Array.isArray(delta.addedSheets) && delta.addedSheets.length > 0;
  const hasDropped = Array.isArray(delta.droppedSheetKeys) && delta.droppedSheetKeys.length > 0;
  const hasMate = delta.matePatch !== undefined && Object.keys(delta.matePatch).length > 0;
  return !hasSheets && !hasAdded && !hasDropped && !hasMate;
}

function alignRowsToTargetHeaders(
  sourceHeaders: readonly TableCellValue[],
  sourceRows: readonly TableRow[],
  targetHeaders: readonly TableCellValue[],
): TableRow[] {
  const sourceIndexByCanonical = new Map<string, number>();
  for (let c = 1; c < sourceHeaders.length; c += 1) {
    const canon = canonicalizeDisplayName(sourceHeaders[c]);
    if (canon && !sourceIndexByCanonical.has(canon)) {
      sourceIndexByCanonical.set(canon, c);
    }
  }
  const aligned: TableRow[] = [];
  for (const row of sourceRows) {
    const nextRow: TableRow = new Array<TableCellValue>(targetHeaders.length).fill(null);
    nextRow[0] = row[0] ?? null;
    for (let c = 1; c < targetHeaders.length; c += 1) {
      const canon = canonicalizeDisplayName(targetHeaders[c]);
      const srcIdx = canon ? sourceIndexByCanonical.get(canon) : undefined;
      if (srcIdx !== undefined) {
        nextRow[c] = row[srcIdx] ?? null;
      }
    }
    aligned.push(nextRow);
  }
  return aligned;
}

function buildCompactSheetFromCatalogSheet(
  sheetKey: string,
  catalog: TableCatalog,
): UdbV3CompactSheet | null {
  const encoded = encodeCatalogCompact(catalog);
  return encoded.sheets.find(s => s.sheetKey === sheetKey) ?? null;
}

function buildSheetGuideFromCatalog(catalog: TableCatalog, updatedAt: number): UdbV3ChatSheetGuide {
  return {
    version: 1,
    updatedAt,
    mate: deepCloneValue(catalog.mate),
    sheets: getSortedSheets(catalog).map(({ sheetKey, sheet }) => ({
      sheetKey,
      uid: sheet.uid,
      name: sheet.name,
      orderNo: sheet.orderNo,
      headers: (sheet.content[0] ?? ['row_id']).slice(),
      ddl: sheet.sourceData.ddl,
      sourceData: deepCloneValue(sheet.sourceData),
      updateConfig: deepCloneValue(sheet.updateConfig),
      exportConfig: deepCloneValue(sheet.exportConfig),
    })),
  };
}

function buildHeaderIndexByName(headers: readonly TableCellValue[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let c = 1; c < headers.length; c += 1) {
    const raw = headers[c];
    if (raw === null || raw === undefined) continue;
    const text = String(raw).trim();
    if (text && !map.has(text)) {
      map.set(text, c);
    }
  }
  return map;
}

function applyDslRowData(
  targetRow: TableRow,
  headers: readonly TableCellValue[],
  headerByName: ReadonlyMap<string, number>,
  rowData: Readonly<Record<string, TableCellValue>>,
): void {
  while (targetRow.length < headers.length) {
    targetRow.push(null);
  }

  for (const [rawKey, value] of Object.entries(rowData)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (key.toLowerCase() === 'row_id') {
      targetRow[0] = value;
      continue;
    }
    const namedColIdx = headerByName.get(key);
    if (namedColIdx !== undefined) {
      targetRow[namedColIdx] = value;
      continue;
    }
    if (/^\d+$/.test(key)) {
      const dataColIdx = Number.parseInt(key, 10);
      const contentIdx = dataColIdx + 1;
      if (contentIdx >= 1 && contentIdx < headers.length) {
        targetRow[contentIdx] = value;
      }
    }
  }
}

/**
 * Resolves special-index locks for one scope, MERGING the legacy flat
 * format (`{ [sheetKey]: boolean }`, written by the visualizer) with the
 * canonical two-level format (`specialIndexLocks[scopeKey][sheetKey]`).
 * Scoped entries win per sheet; flat entries fill the gaps instead of being
 * discarded (previously any scoped write silently swallowed flat unlocks).
 */
export function resolveSpecialIndexLocksForScope(
  rawLocks: Readonly<Record<string, boolean | Readonly<Record<string, boolean>>>> | undefined,
  scopeKey: string,
): Record<string, boolean> {
  if (!rawLocks || !isPlainObject(rawLocks)) {
    return {};
  }
  const out: Record<string, boolean> = {};
  // Flat legacy layer first…
  for (const [key, val] of Object.entries(rawLocks)) {
    if (typeof val === 'boolean') {
      out[key] = val;
    }
  }
  // …then the scoped layer overrides per sheet.
  const scoped = rawLocks[scopeKey];
  if (isPlainObject(scoped)) {
    for (const [sheetKey, val] of Object.entries(scoped)) {
      if (typeof val === 'boolean') {
        out[sheetKey] = val;
      }
    }
  }
  return out;
}

/**
 * Canonical `discardUnauthorizedTableEditsEnabled` read: default TRUE
 * (`!== false`, matching `d681465c` and the settings UI), so a fresh profile
 * that never touched the toggle discards unauthorized statements instead of
 * failing the whole batch.
 */
export function resolveDiscardUnauthorizedTableEdits(
  sections: Readonly<Record<string, unknown>> | undefined,
  override?: boolean,
): boolean {
  if (override !== undefined) return override;
  return sections?.['discardUnauthorizedTableEditsEnabled'] !== false;
}

/**
 * Canonical `tableFillMinResponseLength` read: the normalized
 * `autoFill.minResponseLength` is the single source of truth (the legacy
 * flat `sections.tableFillMinResponseLength` key is migrated there by
 * settings normalization and must never shadow newer UI writes).
 */
export function resolveTableFillMinResponseLength(
  autoFillMinResponseLength: number | undefined,
  sections: Readonly<Record<string, unknown>> | undefined,
): number {
  if (autoFillMinResponseLength !== undefined && Number.isFinite(autoFillMinResponseLength)) {
    return Math.max(0, Math.floor(autoFillMinResponseLength));
  }
  const raw = sections?.['tableFillMinResponseLength'];
  const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

/**
 * Canonical `retainRecentLayers` read. Settings normalization keeps the
 * top-level `sections.retainRecentLayers` and `sections.dataManagement.*`
 * in sync (UI writes both); older nested containers
 * (`storageSettings` / `dataSettings` / `tableSettings`) are honored as
 * fallbacks so every reader agrees on one key priority.
 */
export function resolveRetainRecentLayers(
  sections: Readonly<Record<string, unknown>> | undefined,
): number {
  if (!sections) return 0;
  const candidates: unknown[] = [
    sections['retainRecentLayers'],
    isPlainObject(sections['dataManagement']) ? sections['dataManagement']['retainRecentLayers'] : undefined,
    isPlainObject(sections['storageSettings']) ? sections['storageSettings']['retainRecentLayers'] : undefined,
    isPlainObject(sections['dataSettings']) ? sections['dataSettings']['retainRecentLayers'] : undefined,
    isPlainObject(sections['tableSettings']) ? sections['tableSettings']['retainRecentLayers'] : undefined,
  ];
  for (const candidate of candidates) {
    const value = typeof candidate === 'number' ? candidate : typeof candidate === 'string' ? Number(candidate) : NaN;
    if (Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return 0;
}

/**
 * Shared parser for the persisted `worldbookConfig` section. The form-fill
 * UI writes `source: 'character' | 'manual' | 'active'`; `'active'` (the
 * currently-open chat's worldbook) maps to the read-scope `'chat'` mode —
 * previously it silently fell back to `'character'`.
 */
export function parseWorldbookReadConfigFromSection(raw: unknown): WorldbookReadConfig | null {
  if (!isPlainObject(raw)) return null;
  const sourceRaw = typeof raw['source'] === 'string' ? raw['source'] : typeof raw['sourceMode'] === 'string' ? raw['sourceMode'] : 'character';
  const sourceMode: WorldbookSourceMode =
    sourceRaw === 'manual'
      ? 'manual'
      : sourceRaw === 'chat' || sourceRaw === 'active' || sourceRaw === 'current'
        ? 'chat'
        : 'character';

  const manualBooksRaw = raw['manualSelection'] ?? raw['manualBookNames'];
  const manualBookNames: string[] = [];
  if (typeof manualBooksRaw === 'string' && manualBooksRaw.trim()) {
    manualBookNames.push(manualBooksRaw.trim());
  } else if (Array.isArray(manualBooksRaw)) {
    for (const item of manualBooksRaw) {
      if (typeof item === 'string' && item.trim()) {
        manualBookNames.push(item.trim());
      }
    }
  }

  const enabledEntriesRaw = raw['enabledEntries'] ?? raw['enabledEntriesByBook'];
  let enabledEntriesByBook: Record<string, (number | string)[]> | undefined;
  if (isPlainObject(enabledEntriesRaw)) {
    enabledEntriesByBook = {};
    for (const [bookName, uids] of Object.entries(enabledEntriesRaw)) {
      if (Array.isArray(uids)) {
        enabledEntriesByBook[bookName] = uids.filter(
          (id): id is number | string => typeof id === 'number' || typeof id === 'string',
        );
      }
    }
  }

  const maxCharsRaw = Number(raw['maxTotalChars']);
  const includeConstant = raw['includeConstantEntries'] !== false;
  const includeKeyword = raw['includeKeywordEntries'] !== false;
  const excludeDb = raw['excludeDatabaseGenerated'] === true;
  const excludeOutlineAndSummaryIndex = raw['excludeOutlineAndSummaryIndex'] === true;

  return {
    sourceMode,
    manualBookNames,
    includeConstantEntries: includeConstant,
    includeKeywordEntries: includeKeyword,
    excludeDatabaseGenerated: excludeDb,
    ...(Number.isFinite(maxCharsRaw) && maxCharsRaw >= 0 ? { maxTotalChars: Math.floor(maxCharsRaw) } : {}),
    ...(enabledEntriesByBook !== undefined ? { enabledEntriesByBook } : {}),
    ...(excludeOutlineAndSummaryIndex ? { excludeOutlineAndSummaryIndex: true } : {}),
  };
}

/**
 * Parses a template JSON text (unwrapping legacy double-encoded JSON strings
 * up to 3 levels) into a plain object candidate, or `null`.
 */
function parseTemplateCatalogText(text: string): Record<string, unknown> | null {
  let current: unknown = text;
  for (let depth = 0; depth < 3 && typeof current === 'string'; depth += 1) {
    const trimmed = current.trim();
    if (!trimmed) return null;
    try {
      current = JSON.parse(trimmed) as unknown;
    } catch {
      return null;
    }
  }
  return isPlainObject(current) ? current : null;
}

/**
 * Builds a header-only catalog from a parsed template value (P0-02): every
 * template sheet contributes its definition with only the header row —
 * seed/live rows are stripped, matching master's fresh-chat initialization.
 * Returns `null` when the value has no usable sheet entries.
 */
function buildHeaderOnlyCatalogFromTemplateValue(value: Record<string, unknown>): TableCatalog | null {
  const sheetKeys = Object.keys(value).filter(isSheetKey);
  if (sheetKeys.length === 0) return null;
  const mateRaw = isPlainObject(value['mate']) ? value['mate'] : null;
  const catalog: TableCatalog = {
    mate: mateRaw
      ? (deepCloneValue(mateRaw) as unknown as TableCatalog['mate'])
      : createDefaultEmptyCatalog().mate,
  };
  let usable = 0;
  for (const sheetKey of sheetKeys) {
    const entry = value[sheetKey];
    if (!isPlainObject(entry) || !Array.isArray(entry['content'])) continue;
    const cloned = cloneSheetPreservingExtras(deepCloneValue(entry) as unknown as TableSheet);
    const header = Array.isArray(cloned.content[0]) && cloned.content[0]!.length > 0
      ? cloned.content[0]!.slice()
      : ['row_id'];
    cloned.content = [header];
    delete cloned.seedRows;
    catalog[sheetKey] = cloned;
    usable += 1;
  }
  if (usable === 0) return null;
  try {
    return repairCatalogIntegrity(catalog).catalog;
  } catch {
    return catalog;
  }
}

export class TableDomainService implements ITableDomain {
  private readonly host: IHostGateway;
  private readonly persistence: UnifiedChatPersistence;
  private readonly sqliteEngine: ISqliteEngine;
  private readonly settings: ISettingsDomain | undefined;
  private readonly aiGateway: IAiGateway | undefined;
  private readonly worldbook: IWorldbookDomain | undefined;
  private readonly getLastPlotHistory: (() => string) | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly metaStore: UdbChatMetaStore;

  private readonly epochGuard = new EpochGuard(0);
  private readonly mutationQueue = new KeyedAsyncQueue();
  private readonly tableUpdateListeners = new Set<(event: TableUpdateEvent) => void>();
  private readonly fillStartListeners = new Set<(event: TableFillStartEvent) => void>();
  private readonly fillRunEndedListeners = new Set<() => void>();

  private state: TableSessionState = {
    chatId: null,
    isolationKey: '',
    epoch: 0,
    ready: false,
    origin: 'empty',
    catalog: null,
    lastFrameMessageIndex: null,
    warnings: [],
  };

  private chatMeta: UdbV3ChatMeta | null = null;
  /** Identity anchor for `chatMeta` (same chat array's first message object), guards stale reads after a chat switch. */
  private chatMetaFirstMessage: unknown = null;
  private physicalTableNames: Map<string, string> = new Map();
  private disposed = false;

  constructor(options: TableDomainServiceOptions) {
    this.host = options.host;
    this.persistence = options.persistence;
    this.sqliteEngine = options.sqliteEngine;
    this.settings = options.settings;
    this.aiGateway = options.aiGateway;
    this.worldbook = options.worldbook;
    this.getLastPlotHistory = options.getLastPlotHistory;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.metaStore = new UdbChatMetaStore({ clock: this.clock, logger: this.logger });
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new TableRuntimeNotReadyError('TableDomainService has been disposed.');
    }
  }

  private assertReady(): void {
    this.assertNotDisposed();
    if (!this.state.ready || !this.sqliteEngine.isOpen) {
      throw new TableRuntimeNotReadyError();
    }
  }

  private resolveIsolationKey(explicit?: string): string {
    if (explicit !== undefined) {
      return explicit.trim();
    }
    return this.settings?.getActiveIsolationCode().trim() ?? '';
  }

  private resolveTargetMessageIndex(explicit?: number): number {
    const chat = this.host.getChat();
    if (chat.length === 0) {
      throw new TableMutationError('Cannot commit table changes: chat has no messages.');
    }
    if (explicit !== undefined) {
      if (!Number.isInteger(explicit) || explicit < 0 || explicit >= chat.length) {
        throw new RangeError(
          `Invalid messageIndex ${String(explicit)} for chat length ${chat.length}.`,
        );
      }
      return explicit;
    }
    return chat.length - 1;
  }

  private getCurrentLockConfig(): {
    locksBySheetKey: Readonly<Record<string, TableLockBucket>>;
    specialIndexLocks: Readonly<Record<string, boolean>>;
  } {
    if (!this.settings) {
      return { locksBySheetKey: {}, specialIndexLocks: {} };
    }
    const profile = this.settings.getActiveProfile();
    const scopeKey = getLockScopeKey(this.state.chatId, this.state.isolationKey);
    const locksBySheetKey = profile.tableUpdateLocks[scopeKey] ?? {};
    const specialIndexLocks = resolveSpecialIndexLocksForScope(profile.specialIndexLocks, scopeKey);
    return {
      locksBySheetKey,
      specialIndexLocks,
    };
  }

  /**
   * P0-02: builds the initial header-only catalog for a chat with no v3
   * frames / legacy data, from the active template (`getActiveTemplateJson`)
   * with a default-empty catalog fallback. Master initializes fresh chats
   * in memory from the template (saved to chat history on first update);
   * here the result is hydrated into SQLite only — never persisted as a
   * chat frame at load time, so a 0-message chat cannot fail on commit and
   * a purged slot's tombstone is respected (legacy data is NOT resurrected;
   * only the template shell is materialized, exactly like a new chat).
   */
  private buildInitialCatalogFromTemplate(): TableCatalog {
    let raw = '';
    try {
      raw = this.settings?.getActiveTemplateJson() ?? '';
    } catch (error: unknown) {
      this.logger.warn(
        `[TableDomainService] Failed reading active template for fresh-chat init: ${toErrorMessage(error)}`,
      );
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const parsed = parseTemplateCatalogText(raw);
      if (parsed) {
        const headerOnly = buildHeaderOnlyCatalogFromTemplateValue(parsed);
        if (headerOnly) return headerOnly;
      }
    }
    return createDefaultEmptyCatalog();
  }

  /**
   * Persists flight-mode state to the CURRENT chat's meta only
   * (`chat[0].udb_v3_meta.scopedConfigs[isolationKey]`). Never mirrors into
   * the cross-chat settings profile: a profile mirror combined with a
   * fallback read made Chat A's archived template/hidden rows contaminate
   * Chat B (legacy `d681465c` is chat-scoped for the same reason).
   */
  private async persistFlightModeState(nextState: FlightModeState): Promise<void> {
    const chat = this.host.getChat();
    const isolationKey = this.state.isolationKey;

    if (chat.length > 0 && chat[0]) {
      const existingScoped = this.metaStore.getScopedConfig(chat, isolationKey) ?? {};
      const existingMap = isPlainObject(existingScoped[FLIGHT_MODE_META_FIELD])
        ? { ...(existingScoped[FLIGHT_MODE_META_FIELD] as Record<string, unknown>) }
        : {};
      existingMap[isolationKey] = deepCloneValue(nextState);
      this.metaStore.setScopedConfig(chat, isolationKey, {
        ...existingScoped,
        [FLIGHT_MODE_META_FIELD]: existingMap,
      });
      this.chatMeta = this.metaStore.readChatMeta(chat);
      this.chatMetaFirstMessage = chat[0];
    }
  }

  /**
   * Master lock bookkeeping for the flight big-summary sheet
   * (`setSpecialIndexLockEnabled_ACU(key, false)` on enable,
   * `deleteTableLocksForSheet_ACU(key)` on disable): removes any table /
   * special-index locks registered for the flight sheet so switching
   * flight mode never leaves phantom locks behind.
   */
  private async syncFlightModeSheetLocks(
    bigSummarySheetKey: string,
    mode: 'disable-special-on-enable' | 'delete-on-disable',
  ): Promise<void> {
    if (!this.settings || !bigSummarySheetKey) return;
    const scopeKey = getLockScopeKey(this.state.chatId, this.state.isolationKey);
    try {
      await this.settings.withWrite(draft => {
        const profile = draft.profiles[this.settings!.getActiveIsolationCode()];
        if (!profile) return;
        if (mode === 'disable-special-on-enable') {
          const scoped = profile.specialIndexLocks[scopeKey];
          const scopedRecord = scoped && typeof scoped === 'object' && !Array.isArray(scoped)
            ? scoped
            : {};
          scopedRecord[bigSummarySheetKey] = false;
          profile.specialIndexLocks[scopeKey] = scopedRecord;
          return;
        }
        const tableScoped = profile.tableUpdateLocks[scopeKey];
        if (tableScoped && Object.prototype.hasOwnProperty.call(tableScoped, bigSummarySheetKey)) {
          delete tableScoped[bigSummarySheetKey];
        }
        const specialScoped = profile.specialIndexLocks[scopeKey];
        if (specialScoped && typeof specialScoped === 'object' && !Array.isArray(specialScoped)
          && Object.prototype.hasOwnProperty.call(specialScoped, bigSummarySheetKey)) {
          delete specialScoped[bigSummarySheetKey];
        }
        if (Object.prototype.hasOwnProperty.call(profile.specialIndexLocks, bigSummarySheetKey)) {
          delete profile.specialIndexLocks[bigSummarySheetKey];
        }
      });
    } catch (error: unknown) {
      this.logger.warn(
        `[TableDomainService] Failed syncing flight-mode sheet locks (${mode}): ${toErrorMessage(error)}`,
      );
    }
  }

  private snapshotFlightScopedConfig(chat: ChatMessageRecord[]): Record<string, unknown> | null {
    return this.metaStore.getScopedConfig(chat, this.state.isolationKey);
  }

  private restoreFlightScopedConfig(
    chat: ChatMessageRecord[],
    snapshot: Record<string, unknown> | null,
  ): void {
    const isolationKey = this.state.isolationKey;
    const current = this.metaStore.readChatMeta(chat);
    if (!current) {
      if (snapshot) {
        this.metaStore.setScopedConfig(chat, isolationKey, snapshot);
      }
      return;
    }
    const nextScoped = { ...current.scopedConfigs };
    if (snapshot) {
      nextScoped[isolationKey] = deepCloneValue(snapshot);
    } else {
      delete nextScoped[isolationKey];
    }
    this.metaStore.writeChatMeta(chat, { ...current, scopedConfigs: nextScoped });
    this.chatMeta = this.metaStore.readChatMeta(chat);
    this.chatMetaFirstMessage = chat[0] ?? null;
  }

  private readFlightStateFromScopedConfigs(
    scopedConfigs: Readonly<Record<string, Record<string, unknown>>> | undefined,
    isolationKey: string,
  ): FlightModeState | null {
    if (!scopedConfigs) return null;
    // Primary: the slot for this isolation key. Compat: legacy whole-map
    // stuffed under the '' slot by older migrators
    // (`scopedConfigs[''].flightModeByIsolationKey[code]`).
    const candidates: Array<Record<string, unknown> | undefined> = [
      scopedConfigs[isolationKey],
      isolationKey === '' ? undefined : scopedConfigs[''],
    ];
    for (const scoped of candidates) {
      if (!scoped || !isPlainObject(scoped[FLIGHT_MODE_META_FIELD])) continue;
      const rawMap = scoped[FLIGHT_MODE_META_FIELD] as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(rawMap, isolationKey)) {
        return normalizeFlightModeState(rawMap[isolationKey]);
      }
    }
    return null;
  }

  getFlightModeState(): FlightModeState {
    const isolationKey = this.state.isolationKey;
    const chat = this.host.getChat();

    // 1. In-memory merged meta captured at load (includes legacy
    //    `chatMetadata` merge), only when it belongs to the current chat.
    if (this.chatMeta && this.chatMetaFirstMessage !== null && chat[0] === this.chatMetaFirstMessage) {
      const fromMemory = this.readFlightStateFromScopedConfigs(this.chatMeta.scopedConfigs, isolationKey);
      if (fromMemory) return fromMemory;
    }

    // 2. Direct read of the current chat's `udb_v3_meta`.
    try {
      const meta = this.metaStore.readChatMeta(chat);
      const fromDirect = this.readFlightStateFromScopedConfigs(meta?.scopedConfigs, isolationKey);
      if (fromDirect) return fromDirect;
    } catch (error: unknown) {
      this.logger.warn(`[TableDomainService] Failed reading flight mode meta: ${toErrorMessage(error)}`);
    }

    // 3. Legacy merged view (authoritative `chatMetadata` + `chat[0]` legacy
    //    fields) for chats whose flight state has not been written to
    //    `udb_v3_meta` yet. Still strictly this chat's data.
    try {
      const loaded = this.persistence.loadChatMeta(
        chat,
        this.host.getChatMetadata?.() ?? null,
        this.host.getChatId(),
      );
      const fromLegacy = this.readFlightStateFromScopedConfigs(loaded.meta?.scopedConfigs, isolationKey);
      if (fromLegacy) return fromLegacy;
    } catch (error: unknown) {
      this.logger.warn(`[TableDomainService] Failed reading legacy flight mode meta: ${toErrorMessage(error)}`);
    }

    return createDisabledFlightModeState();
  }

  getHiddenChronicleRowIds(): string[] {
    const state = this.getFlightModeState();
    return state.enabled ? state.hiddenRowIds.slice() : [];
  }

  /**
   * Per-chat prompt projection: when flight mode is enabled for THIS chat,
   * returns a catalog view with hidden chronicle rows filtered out.
   * Worldbook sync/injection, template-vars evaluation, and manual fill must
   * all route catalogs through this helper so summarized rows never leak
   * back into prompts. Returns the input unchanged when flight mode is off.
   */
  projectCatalogForPrompt(catalog?: TableCatalog | null): TableCatalog | null {
    const target = catalog ?? this.state.catalog;
    if (!target) return null;
    const state = this.getFlightModeState();
    if (!state.enabled || state.hiddenRowIds.length === 0) {
      return cloneCatalogPreservingExtras(target);
    }
    return filterFlightModeHiddenRows(target, state.hiddenRowIds);
  }

  /**
   * Commits the flight-mode catalog first and persists the flight state
   * only after the commit succeeds (legacy failure-boundary semantics).
   * On failure while the session epoch is still current, the scoped flight
   * config snapshot is restored and the previous catalog is re-committed +
   * re-hydrated so state/SQLite/meta never disagree.
   */
  private async commitFlightTransition(
    capturedEpoch: EpochToken,
    previousCatalog: TableCatalog,
    nextCatalog: TableCatalog,
    nextState: FlightModeState,
    messageIndex?: number,
  ): Promise<{ readonly ok: boolean; readonly reason?: FlightModeTransitionResult['reason'] }> {
    const chat = this.host.getChat();
    const scopedSnapshot = this.snapshotFlightScopedConfig(chat);
    try {
      this.sqliteEngine.transaction(() => {
        hydrateCatalogToSqlite(this.sqliteEngine, nextCatalog, { logger: this.logger });
      });
      await this.commitCatalogAndNotify(
        capturedEpoch,
        previousCatalog,
        nextCatalog,
        'system',
        messageIndex,
        false,
      );
      await this.persistFlightModeState(nextState);
      return { ok: true };
    } catch (error: unknown) {
      if (error instanceof StaleEpochError) {
        throw error;
      }
      this.logger.warn(
        `[TableDomainService] Flight mode transition failed (${toErrorMessage(error)}); attempting rollback.`,
      );
      const stillCurrent = this.epochGuard.isCurrent(capturedEpoch) && !this.disposed;
      const sameChat = this.host.getChat()[0] === chat[0];
      if (stillCurrent && sameChat) {
        try {
          this.restoreFlightScopedConfig(chat, scopedSnapshot);
          this.sqliteEngine.transaction(() => {
            hydrateCatalogToSqlite(this.sqliteEngine, previousCatalog, { logger: this.logger });
          });
          await this.commitCatalogAndNotify(
            capturedEpoch,
            nextCatalog,
            previousCatalog,
            'system',
            messageIndex,
            false,
          );
        } catch (rollbackError: unknown) {
          this.logger.warn(
            `[TableDomainService] Flight mode rollback failed: ${toErrorMessage(rollbackError)}`,
          );
        }
      }
      return { ok: false, reason: 'state_persist_failed' };
    }
  }

  async transitionFlightMode(
    enabled: boolean,
    options: {
      readonly messageIndex?: number;
      /** When true, proceed despite template edits made during flight mode (overwrites them with the archived template). */
      readonly confirmTemplateScopeChange?: boolean;
    } = {},
  ): Promise<FlightModeTransitionResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation<FlightModeTransitionResult>(
      capturedEpoch,
      async (): Promise<FlightModeTransitionResult> => {
        const currentState = this.getFlightModeState();
        const previousCatalog = this.state.catalog
          ? cloneCatalogPreservingExtras(this.state.catalog)
          : null;

        if (!previousCatalog) {
          return {
            ok: false,
            state: currentState,
            reason: 'catalog_unavailable',
          };
        }

        if (enabled) {
          if (currentState.enabled) {
            return { ok: false, state: currentState, reason: 'already_enabled' };
          }
          const check = canEnableFlightMode(previousCatalog, currentState);
          if (!check.canEnable) {
            return {
              ok: false,
              state: currentState,
              reason: check.reason,
              visibleCount: check.visibleChronicleRowCount,
            };
          }
          const chronicleKey = findChronicleSheetKey(previousCatalog);
          const chronicleSheet = chronicleKey ? getSheetFromCatalog(previousCatalog, chronicleKey) : null;
          if (!chronicleKey || !chronicleSheet) {
            return { ok: false, state: currentState, reason: 'chronicle_not_found' };
          }

          // P0-23: a pre-existing NON-flight custom 「大总结」sheet (or a sheet
          // squatting on the flight key) blocks enabling — refuse instead of
          // overwriting its definition with the flight_big_summary schema.
          // (`canEnableFlightMode` already checks this; keep an explicit
          // guard at the transition boundary for defense in depth.)
          if (findNonFlightBigSummarySheet(previousCatalog) || hasFlightBigSummaryKeyCollision(previousCatalog)) {
            return {
              ok: false,
              state: currentState,
              reason: 'big_summary_sheet_key_conflict',
              visibleCount: check.visibleChronicleRowCount,
            };
          }

          // Lightweight template-only shell archive (headers/DDL/configs,
          // NO live row data) — keeps chat meta lean; disable-time restore
          // overlays current rows onto these definitions by header.
          const templateArchive = buildLightweightFlightTemplateArchive(previousCatalog);
          const chronicleExportConfigArchive = deepCloneValue(chronicleSheet.exportConfig);
          const nextCatalog = cloneCatalogPreservingExtras(previousCatalog);
          const bigSummarySheet = buildFlightModeBigSummarySheet(chronicleSheet, nextCatalog);

          const bigSummarySheetKey = FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY;
          nextCatalog[bigSummarySheetKey] = bigSummarySheet;

          // Legacy parity: enabling rewrites the chronicle export to a single
          // constant entry with no extra index (original archived above and
          // restored on disable), otherwise worldbook sync keeps emitting
          // (and re-injecting) per-row chronicle entries.
          const nextChronicleSheet = chronicleKey ? getSheetFromCatalog(nextCatalog, chronicleKey) : null;
          if (nextChronicleSheet) {
            nextChronicleSheet.exportConfig = {
              ...nextChronicleSheet.exportConfig,
              entryType: 'constant',
              extraIndexEnabled: false,
            };
          }

          const nextState: FlightModeState = {
            enabled: true,
            enabledAt: this.clock.now(),
            hiddenRowIds: currentState.hiddenRowIds.slice(),
            bigSummarySheetKey,
            archive: {
              chronicleExportConfig: chronicleExportConfigArchive,
              templateCatalog: templateArchive,
              enabledTemplateFingerprint: fingerprintFlightTemplateDefinitions(nextCatalog),
            },
          };

          const committed = await this.commitFlightTransition(
            capturedEpoch,
            previousCatalog,
            nextCatalog,
            nextState,
            options.messageIndex,
          );
          if (!committed.ok) {
            return { ok: false, state: this.getFlightModeState(), reason: committed.reason ?? 'commit_failed' };
          }
          // Master: the flight sheet's special-index lock is forced off on enable.
          await this.syncFlightModeSheetLocks(bigSummarySheetKey, 'disable-special-on-enable');
          return { ok: true, state: nextState, visibleCount: check.visibleChronicleRowCount };
        }

        // Disable flight mode
        if (!currentState.enabled) {
          return { ok: false, state: currentState, reason: 'already_disabled' };
        }

        const archive = currentState.archive;
        const bigSummaryKey = currentState.bigSummarySheetKey || FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY;

        // Resolve the pre-flight restore catalog: vnext `templateCatalog` or
        // legacy `templateScope` / `enabledTemplateStr` shapes. When the
        // archive records that no chat template scope existed
        // (`templateScopeWasAbsent`) and only the chronicle export was kept,
        // the restore base is the current catalog minus the big-summary
        // sheet with the archived chronicle export applied (legacy
        // recovery semantics).
        let restoreCatalog = parseLegacyFlightTemplateCatalog(archive);
        if (!restoreCatalog && archive?.templateScopeWasAbsent && archive.chronicleExportConfig) {
          restoreCatalog = cloneCatalogPreservingExtras(previousCatalog);
          if (Object.prototype.hasOwnProperty.call(restoreCatalog, bigSummaryKey)) {
            delete restoreCatalog[bigSummaryKey];
          }
          for (const { sheetKey, sheet } of getSortedSheets(restoreCatalog)) {
            if (sheet.name === FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME && sheet.uid === FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY) {
              delete restoreCatalog[sheetKey];
            }
          }
          const recoveredChronicleKey = findChronicleSheetKey(restoreCatalog);
          const recoveredChronicle = recoveredChronicleKey
            ? getSheetFromCatalog(restoreCatalog, recoveredChronicleKey)
            : null;
          if (recoveredChronicle) {
            recoveredChronicle.exportConfig = deepCloneValue(archive.chronicleExportConfig);
          }
        }

        let nextCatalog: TableCatalog;
        if (restoreCatalog) {
          // Template-change gate: if sheet definitions were edited while
          // flight mode was on, require explicit confirmation before the
          // archived template overwrites them (row-data changes alone never
          // trigger this). Legacy archives without a recorded fingerprint
          // compare against the reconstructed enabled fingerprint.
          const expectedFingerprint = archive?.enabledTemplateFingerprint
            && archive.enabledTemplateFingerprint.trim().length > 0
            ? archive.enabledTemplateFingerprint
            : fingerprintExpectedEnabledFlightTemplate(restoreCatalog, previousCatalog, bigSummaryKey);
          const currentFingerprint = fingerprintFlightTemplateDefinitions(previousCatalog);
          if (
            currentFingerprint !== expectedFingerprint
            && options.confirmTemplateScopeChange !== true
          ) {
            return { ok: false, state: currentState, reason: 'template_scope_changed' };
          }

          // Restore archived definitions wholesale (overwriting edits made
          // during flight, resurrecting sheets deleted during flight, and
          // dropping sheets added during flight — including 大总结), while
          // preserving current data rows aligned to the archived headers
          // for sheets that still exist.
          nextCatalog = {
            mate: deepCloneValue(restoreCatalog.mate),
          };
          for (const { sheetKey, sheet: archivedSheet } of getSortedSheets(restoreCatalog)) {
            const restoredSheet = cloneSheetPreservingExtras(archivedSheet);
            const currentSheet = getSheetFromCatalog(previousCatalog, sheetKey);
            if (currentSheet) {
              const targetHeaders = restoredSheet.content[0] ?? ['row_id'];
              const currentHeaders = currentSheet.content[0] ?? ['row_id'];
              const currentRows = currentSheet.content.slice(1);
              if (currentRows.length > 0) {
                restoredSheet.content = [
                  targetHeaders.slice(),
                  ...alignRowsToTargetHeaders(currentHeaders, currentRows, targetHeaders),
                ];
              }
            }
            nextCatalog[sheetKey] = restoredSheet;
          }
          // Belt-and-braces: the big-summary sheet never survives disable,
          // even if a malformed archive happens to contain it.
          if (Object.prototype.hasOwnProperty.call(nextCatalog, bigSummaryKey)) {
            delete nextCatalog[bigSummaryKey];
          }
          for (const { sheetKey, sheet } of getSortedSheets(nextCatalog)) {
            if (sheet.name === FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME && sheet.uid === FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY) {
              delete nextCatalog[sheetKey];
            }
          }
        } else {
          // No usable archive (e.g. state crafted before archives existed):
          // minimal safe disable — remove 大总结 and restore the chronicle
          // export when archived, leaving every other sheet untouched so
          // the user can always turn flight mode off.
          nextCatalog = cloneCatalogPreservingExtras(previousCatalog);
          if (Object.prototype.hasOwnProperty.call(nextCatalog, bigSummaryKey)) {
            delete nextCatalog[bigSummaryKey];
          }
          for (const { sheetKey, sheet } of getSortedSheets(nextCatalog)) {
            if (sheet.name === FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME && sheet.uid === FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY) {
              delete nextCatalog[sheetKey];
            }
          }
          if (archive?.chronicleExportConfig) {
            const chronicleKey = findChronicleSheetKey(nextCatalog);
            const chronicleSheet = chronicleKey ? getSheetFromCatalog(nextCatalog, chronicleKey) : null;
            if (chronicleSheet) {
              chronicleSheet.exportConfig = deepCloneValue(archive.chronicleExportConfig);
            }
          }
        }

        const nextState: FlightModeState = createDisabledFlightModeState();
        const committed = await this.commitFlightTransition(
          capturedEpoch,
          previousCatalog,
          nextCatalog,
          nextState,
          options.messageIndex,
        );
        if (!committed.ok) {
          return { ok: false, state: this.getFlightModeState(), reason: committed.reason ?? 'commit_failed' };
        }
        // Master: delete all table/special-index locks for the flight sheet on disable.
        await this.syncFlightModeSheetLocks(bigSummaryKey, 'delete-on-disable');
        await this.syncFlightModeSheetLocks(FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY, 'delete-on-disable');
        return { ok: true, state: nextState };
      },
    );
  }

  private emitTableUpdated(event: TableUpdateEvent): void {
    for (const listener of this.tableUpdateListeners) {
      try {
        listener(event);
      } catch (error: unknown) {
        this.logger.warn(`[TableDomainService] onTableUpdated listener failed: ${toErrorMessage(error)}`);
      }
    }
  }

  private emitFillStart(event: TableFillStartEvent): void {
    for (const listener of this.fillStartListeners) {
      try {
        listener(event);
      } catch (error: unknown) {
        this.logger.warn(`[TableDomainService] onFillStart listener failed: ${toErrorMessage(error)}`);
      }
    }
  }

  private emitFillRunEnded(): void {
    for (const listener of this.fillRunEndedListeners) {
      try {
        listener();
      } catch (error: unknown) {
        this.logger.warn(`[TableDomainService] onFillRunEnded listener failed: ${toErrorMessage(error)}`);
      }
    }
  }

  private resolveFillPresetId(group: FillGroupPlan, catalog: TableCatalog): string | undefined {
    if (group.presetId && group.presetId.trim().length > 0) {
      return group.presetId.trim();
    }
    if (!this.settings) return undefined;
    const profile = this.settings.getActiveProfile();
    const sections = profile.sections;
    const presets = this.settings.listApiPresets();

    const matchPresetId = (raw: unknown): string | undefined => {
      if (typeof raw !== 'string') return undefined;
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      const matched = presets.find(preset => preset.id === trimmed || preset.name === trimmed);
      return matched ? matched.id : trimmed;
    };

    const overridesRaw = sections['tableApiPresetOverridesByName'];
    if (isPlainObject(overridesRaw)) {
      for (const sheetKey of group.sheetKeys) {
        const sheet = getSheetFromCatalog(catalog, sheetKey);
        if (!sheet) continue;
        const resolved = matchPresetId(overridesRaw[sheet.name]);
        if (resolved) return resolved;
      }
    }

    const fallbackPreset = matchPresetId(sections['tableApiPreset']);
    return fallbackPreset;
  }

  private resolvePresetIdBySheetNameMap(): Record<string, string> {
    if (!this.settings) return {};
    const sections = this.settings.getActiveProfile().sections;
    const presets = this.settings.listApiPresets();
    const overridesRaw = sections['tableApiPresetOverridesByName'];
    if (!isPlainObject(overridesRaw)) return {};

    const out: Record<string, string> = {};
    for (const [sheetName, raw] of Object.entries(overridesRaw)) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const matched = presets.find(preset => preset.id === trimmed || preset.name === trimmed);
      out[sheetName] = matched ? matched.id : trimmed;
    }
    return out;
  }

  /**
   * Unified fill-message assembly used by BOTH auto-fill (`runFillBatch`)
   * and manual/catch-up fill: resolves the configured `charCardPrompt`,
   * legacy extract/exclude rules AND `*Tags`, worldbook `$4`/`$9` texts,
   * `$6` plot history, persona, physical table names, flight-mode hidden
   * rows, and `core/template-vars` evaluation (numeric → DB/SQL → if-blocks,
   * seeded with this wave's actual `$1` context). Manual callers must use
   * this instead of hand-assembling prompts.
   */
  async buildFillMessages(
    group: FillGroupPlan,
    catalog?: TableCatalog | null,
    options: BuildFillMessagesOptions = {},
    worldbookCache?: WorldbookCollectCache,
  ): Promise<AiChatMessage[]> {
    const effectiveCatalog = catalog ?? this.state.catalog ?? cloneCatalogPreservingExtras(createDefaultEmptyCatalog());
    const sections = this.settings?.getActiveProfile().sections;
    const charCardPrompt = options.charCardPromptOverride !== undefined
      ? parseCharCardPrompt(options.charCardPromptOverride)
      : sections
        ? parseCharCardPrompt(sections['charCardPrompt'])
        : undefined;
    const extractRules = sections
      ? parseBoundaryRulePairs(sections['tableContextExtractRules'], sections['tableContextExtractTags'])
      : undefined;
    const excludeRules = sections
      ? parseBoundaryRulePairs(sections['tableContextExcludeRules'], sections['tableContextExcludeTags'])
      : undefined;

    const chat = this.host.getChat();
    let worldbookText = options.worldbookText ?? '';
    let nonDbWorldbookText = options.nonDbWorldbookText ?? '';

    if (
      this.worldbook
      && sections
      && options.worldbookText === undefined
      && options.nonDbWorldbookText === undefined
    ) {
      const wbConfig = parseWorldbookReadConfigFromSection(sections['worldbookConfig']);
      if (wbConfig) {
        const upperBound = options.maxContextMessageIndex !== undefined && Number.isInteger(options.maxContextMessageIndex)
          ? Math.max(-1, Math.min(options.maxContextMessageIndex, chat.length - 1))
          : chat.length - 1;
        const depthForMatch = options.contextDepth ?? group.contextDepth ?? 3;
        const matchSlice = chat.slice(
          0,
          upperBound + 1,
        ).slice(-Math.max(2, (depthForMatch || 3) * 2));
        const recentMatchText = matchSlice
          .map(msg => (typeof msg.mes === 'string' ? msg.mes : ''))
          .join('\n');
        const cacheKey = `${JSON.stringify({
          sourceMode: wbConfig.sourceMode,
          manualBookNames: wbConfig.manualBookNames,
          includeConstantEntries: wbConfig.includeConstantEntries,
          includeKeywordEntries: wbConfig.includeKeywordEntries,
          excludeDatabaseGenerated: wbConfig.excludeDatabaseGenerated,
          maxTotalChars: wbConfig.maxTotalChars,
          enabledEntriesByBook: wbConfig.enabledEntriesByBook,
        })}\n${recentMatchText}`;
        try {
          let pending = worldbookCache?.get(cacheKey);
          if (!pending) {
            pending = (async (): Promise<WorldbookCollectCacheEntry> => {
              const collected = await this.worldbook!.collectWorldbookContext(wbConfig, recentMatchText);
              if (wbConfig.excludeDatabaseGenerated) {
                return { worldbookText: collected.formattedText, nonDbWorldbookText: collected.formattedText };
              }
              const nonDbCollected = await this.worldbook!.collectWorldbookContext(
                { ...wbConfig, excludeDatabaseGenerated: true },
                recentMatchText,
              );
              return {
                worldbookText: collected.formattedText,
                nonDbWorldbookText: nonDbCollected.formattedText,
              };
            })();
            worldbookCache?.set(cacheKey, pending);
          }
          const collectedEntry = await pending;
          worldbookText = collectedEntry.worldbookText;
          nonDbWorldbookText = collectedEntry.nonDbWorldbookText;
        } catch (error: unknown) {
          worldbookCache?.delete(cacheKey);
          this.logger.warn(
            `[TableDomainService] Failed collecting worldbook context for fill: ${toErrorMessage(error)}`,
          );
        }
      }
    }

    const lastPlotHistory = this.getLastPlotHistory?.() ?? '';
    const personaDescription = this.host.getPersonaDescription();
    const hiddenChronicleRowIds = this.getHiddenChronicleRowIds();

    const promptTemplateSection = isPlainObject(sections?.['promptTemplateSettings'])
      ? sections['promptTemplateSettings'] as Record<string, unknown>
      : undefined;
    const maxNestingRaw = Number(promptTemplateSection?.['maxNestingDepth']);

    const nativeToolsEnabled = options.nativeToolsEnabled !== undefined
      ? options.nativeToolsEnabled
      : sections?.['tableFillNativeToolsEnabled'] === true;

    return buildTableFillMessages({
      group,
      catalog: effectiveCatalog,
      chat,
      physicalTableNames: this.physicalTableNames,
      contextDepth: options.contextDepth ?? group.contextDepth,
      maxContextMessageIndex: options.maxContextMessageIndex,
      minContextMessageIndex: options.minContextMessageIndex,
      tableContextExtractRules: extractRules,
      tableContextExcludeRules: excludeRules,
      charCardPrompt,
      worldbookText,
      nonDbWorldbookText,
      lastPlotHistory,
      extraHint: options.extraHint,
      userName: this.host.getUserName(),
      personaDescription,
      characterDescription: this.host.getCurrentCharacter()?.description,
      hiddenChronicleRowIds,
      nativeToolsEnabled,
      sqliteEngine: this.sqliteEngine.isOpen ? this.sqliteEngine : undefined,
      seedContent: options.seedContent,
      promptTemplateEnabled: promptTemplateSection?.['enabled'] !== false,
      maxNestingDepth: Number.isFinite(maxNestingRaw) && maxNestingRaw > 0
        ? Math.floor(maxNestingRaw)
        : undefined,
      logger: this.logger,
    });
  }

  private async buildConfiguredFillMessages(
    group: FillGroupPlan,
    catalog: TableCatalog,
    options: BuildFillMessagesOptions = {},
    worldbookCache?: WorldbookCollectCache,
  ): Promise<AiChatMessage[]> {
    return this.buildFillMessages(group, catalog, options, worldbookCache);
  }

  getChatMeta(): UdbV3ChatMeta | null {
    return this.chatMeta ? deepCloneValue(this.chatMeta) : null;
  }

  getSessionState(): TableSessionState {
    return {
      ...this.state,
      warnings: this.state.warnings.slice(),
    };
  }

  isSqlReadReady(): boolean {
    return !this.disposed && this.state.ready && this.sqliteEngine.isOpen;
  }

  getCatalog(): TableCatalog | null {
    return this.state.catalog ? cloneCatalogPreservingExtras(this.state.catalog) : null;
  }

  /**
   * Loads chat meta through the persistence facade WITH the host's
   * authoritative `chatMetadata` (owner-validated) so legacy `ScopedConfig`
   * and `InternalSheetGuide` are visible — and preserved on first write —
   * instead of being shadowed by a fresh empty `udb_v3_meta`.
   */
  private refreshChatMeta(chat: ChatMessageRecord[] = this.host.getChat()): void {
    const result = this.persistence.loadChatMeta(
      chat,
      this.host.getChatMetadata?.() ?? null,
      this.host.getChatId(),
    );
    this.chatMeta = result.meta ? deepCloneValue(result.meta) : null;
    this.chatMetaFirstMessage = chat[0] ?? null;
  }

  /** `commitSlot` forwarding authoritative host `chatMetadata`/`activeChatId` for first-write legacy meta extraction. */
  private commitSlotWithHostMeta(
    chat: ChatMessageRecord[],
    messageIndex: number,
    isolationKey: string,
    nextCatalog: TableCatalog,
    options: Parameters<UnifiedChatPersistence['commitSlot']>[4],
  ): CommitFrameResult {
    return this.persistence.commitSlot(chat, messageIndex, isolationKey, nextCatalog, {
      ...options,
      chatMetadata: options.chatMetadata ?? this.host.getChatMetadata?.() ?? null,
      activeChatId: options.activeChatId ?? this.state.chatId ?? this.host.getChatId(),
    });
  }

  async loadChatSession(
    isolationKey?: string,
    upToMessageIndex?: number,
  ): Promise<TableSessionState> {
    this.assertNotDisposed();

    const loadEpoch = this.epochGuard.advance();
    const nextChatId = this.host.getChatId();
    const nextIsolationKey = this.resolveIsolationKey(isolationKey);

    // Gate reads/writes immediately until hydration finishes cleanly.
    this.state = {
      chatId: nextChatId,
      isolationKey: nextIsolationKey,
      epoch: loadEpoch,
      ready: false,
      origin: 'empty',
      catalog: null,
      lastFrameMessageIndex: null,
      warnings: [],
    };
    this.physicalTableNames = new Map();
    this.chatMeta = null;
    this.chatMetaFirstMessage = null;

    this.sqliteEngine.close();
    await this.sqliteEngine.open();
    this.epochGuard.assertCurrent(
      loadEpoch,
      `loadChatSession superseded while opening SQLite (epoch ${loadEpoch}).`,
    );

    const chat = this.host.getChat();
    const replay = await this.persistence.hydrateSlotToSqlite(
      this.sqliteEngine,
      chat,
      nextIsolationKey,
      upToMessageIndex,
    );
    this.epochGuard.assertCurrent(
      loadEpoch,
      `loadChatSession superseded during hydration (epoch ${loadEpoch}).`,
    );

    this.refreshChatMeta(chat);

    if (replay.found && replay.catalog !== null) {
      this.physicalTableNames = resolvePhysicalTableNames(replay.catalog);
      this.state = {
        chatId: nextChatId,
        isolationKey: nextIsolationKey,
        epoch: loadEpoch,
        ready: true,
        origin: replay.source,
        catalog: cloneCatalogPreservingExtras(replay.catalog),
        lastFrameMessageIndex: replay.lastFrameMessageIndex,
        warnings: replay.warnings.slice(),
      };
    } else {
      // P0-02: fresh / empty / purged chat — materialize a header-only
      // catalog from the active template (master parity) so the session is
      // immediately usable (`ready`, valid `getCatalog()`, SQLite hydrated)
      // and the first auto/manual fill works instead of failing with
      // `catalog_missing` / "no table catalog is loaded". The shell lives
      // in memory + SQLite only; no frame is written to host chat here, so
      // opening a 0-message chat never attempts an empty-frame persist.
      let materialized: TableCatalog | null = null;
      try {
        materialized = this.buildInitialCatalogFromTemplate();
        this.sqliteEngine.transaction(() => {
          hydrateCatalogToSqlite(this.sqliteEngine, materialized!, { logger: this.logger });
        });
      } catch (error: unknown) {
        this.logger.warn(
          `[TableDomainService] Failed materializing fresh-chat template catalog: ${toErrorMessage(error)}`,
        );
        materialized = null;
      }
      this.epochGuard.assertCurrent(
        loadEpoch,
        `loadChatSession superseded during fresh-chat materialization (epoch ${loadEpoch}).`,
      );
      if (materialized) {
        this.physicalTableNames = resolvePhysicalTableNames(materialized);
      } else {
        this.physicalTableNames = new Map();
      }
      this.state = {
        chatId: nextChatId,
        isolationKey: nextIsolationKey,
        epoch: loadEpoch,
        ready: true,
        origin: replay.source,
        catalog: materialized ? cloneCatalogPreservingExtras(materialized) : null,
        lastFrameMessageIndex: null,
        warnings: replay.warnings.slice(),
      };
    }

    return this.getSessionState();
  }

  queryReadOnly(sql: string, params?: readonly SqlCellValue[]): QueryResult {
    this.assertReady();
    return this.sqliteEngine.query(sql, params, { readOnly: true });
  }

  private async enqueueSessionMutation<T>(
    capturedEpoch: EpochToken,
    fn: (scope: {
      chatId: string | null;
      isolationKey: string;
      scopeKey: string;
    }) => Promise<T> | T,
  ): Promise<T> {
    this.assertReady();
    const chatId = this.state.chatId;
    const isolationKey = this.state.isolationKey;
    const scopeKey = getLockScopeKey(chatId, isolationKey);

    return this.mutationQueue.enqueue(scopeKey, async () => {
      this.assertNotDisposed();
      this.epochGuard.assertCurrent(
        capturedEpoch,
        `Mutation aborted: session epoch ${capturedEpoch} is stale (current ${this.epochGuard.current()}).`,
      );
      return fn({ chatId, isolationKey, scopeKey });
    });
  }

  private async commitCatalogAndNotify(
    capturedEpoch: EpochToken,
    previousCatalog: TableCatalog | null,
    nextCatalog: TableCatalog,
    source: UdbV3MutationSource,
    messageIndex?: number,
    skipIfUnchanged = true,
  ): Promise<{ commitResult: CommitFrameResult; changedSheetKeys: string[] }> {
    this.epochGuard.assertCurrent(
      capturedEpoch,
      `Commit aborted: session epoch ${capturedEpoch} is stale (current ${this.epochGuard.current()}).`,
    );

    const chat = this.host.getChat();
    const targetIndex = this.resolveTargetMessageIndex(messageIndex);
    const isolationKey = this.state.isolationKey;
    const chatId = this.state.chatId;
    const changedSheetKeys = computeChangedSheetKeys(previousCatalog, nextCatalog);

    const commitResult = this.commitSlotWithHostMeta(
      chat,
      targetIndex,
      isolationKey,
      nextCatalog,
      {
        source,
        previousCatalog,
        skipIfUnchanged,
      },
    );

    const nextPhysicalMap = resolvePhysicalTableNames(nextCatalog);
    let persisted = false;
    if (commitResult.written) {
      this.epochGuard.assertCurrent(
        capturedEpoch,
        `Save aborted: session epoch ${capturedEpoch} is stale (current ${this.epochGuard.current()}).`,
      );
      persisted = await this.host.saveChat();
      // First write may have materialized legacy meta into `udb_v3_meta`;
      // refresh the merged view so `getChatMeta()` never serves the stale
      // pre-migration snapshot.
      if (this.epochGuard.isCurrent(capturedEpoch) && !this.disposed) {
        try {
          this.refreshChatMeta(chat);
        } catch (error: unknown) {
          this.logger.warn(`[TableDomainService] Failed refreshing chat meta after commit: ${toErrorMessage(error)}`);
        }
      }
    }

    if (this.epochGuard.isCurrent(capturedEpoch) && !this.disposed) {
      this.physicalTableNames = nextPhysicalMap;
      this.state = {
        ...this.state,
        catalog: cloneCatalogPreservingExtras(nextCatalog),
        origin: commitResult.written ? 'udb_v3' : this.state.origin,
        lastFrameMessageIndex: commitResult.written
          ? commitResult.messageIndex
          : this.state.lastFrameMessageIndex,
      };

      if (commitResult.written || changedSheetKeys.length > 0) {
        this.emitTableUpdated({
          chatId,
          isolationKey,
          epoch: capturedEpoch,
          persisted,
          source,
          changedSheetKeys,
          catalog: cloneCatalogPreservingExtras(nextCatalog),
        });
      }
    }

    return { commitResult, changedSheetKeys };
  }

  /**
   * Fallback-column safety guard for domain-side sequencing: the pure
   * detector falls back to the LAST column when no 编码/索引 header exists
   * (master), but a summary sheet whose last column holds free text
   * (e.g. a minimal `['row_id','事件']` chronicle) must not have that text
   * renumbered into codes. Sequencing proceeds when an explicit
   * 编码/索引 header exists, or when every non-blank fallback cell is
   * code-like (short ASCII token / blank).
   */
  private hasSequencibleSummaryIndexColumn(sheet: TableSheet): boolean {
    const headers = sheet.content[0] ?? [];
    for (let c = 1; c < headers.length; c += 1) {
      const text = headers[c] === null || headers[c] === undefined ? '' : String(headers[c]).trim();
      if (text && /code_index|index_code|编码|索引/i.test(text)) return true;
    }
    const indexCol = getSummaryIndexColumnIndex(sheet);
    if (indexCol < 1) return false;
    for (let r = 1; r < sheet.content.length; r += 1) {
      const raw = sheet.content[r]?.[indexCol];
      if (raw === null || raw === undefined) continue;
      const text = String(raw).trim();
      if (text.length === 0) continue;
      if (text.length > 24 || !/^[A-Za-z0-9_\-\s]+$/.test(text)) return false;
    }
    return true;
  }

  private applySummarySequences(
    catalog: TableCatalog,
    changedSheetKeys: ReadonlySet<string>,
    specialIndexLocks: Readonly<Record<string, boolean>>,
  ): { catalog: TableCatalog; updated: boolean } {
    let updated = false;
    const next = cloneCatalogPreservingExtras(catalog);

    for (const sheetKey of changedSheetKeys) {
      const sheet = getSheetFromCatalog(next, sheetKey);
      if (!sheet || !isSummaryOrChronicleSheet(sheet)) continue;
      if (!this.hasSequencibleSummaryIndexColumn(sheet)) continue;
      // P0-09 master semantics: special-index lock ENABLED (default true,
      // i.e. anything except explicit false) renumbers the whole column
      // sequentially; disabled leaves codes intact.
      const lockEnabled = specialIndexLocks[sheetKey] !== false;
      const result = applySummaryIndexSequence(sheet, {
        locked: lockEnabled,
        enabled: lockEnabled,
      });
      if (result.reassignedCount > 0) {
        next[sheetKey] = result.sheet;
        updated = true;
      }
    }

    return { catalog: next, updated };
  }

  private applyDslCommandsToCatalog(
    catalog: TableCatalog,
    commands: readonly ParsedDslCommand[],
    allowedSheetKeys?: ReadonlySet<string>,
  ): { catalog: TableCatalog; changes: number; executed: number } {
    const next = cloneCatalogPreservingExtras(catalog);
    const sorted = getSortedSheets(next);
    let changes = 0;
    let executed = 0;

    for (const cmd of commands) {
      const targetEntry = sorted[cmd.sheetIndex];
      if (!targetEntry) continue;
      if (allowedSheetKeys && !allowedSheetKeys.has(targetEntry.sheetKey)) {
        continue;
      }
      const sheet = getSheetFromCatalog(next, targetEntry.sheetKey);
      if (!sheet) continue;
      const headers = sheet.content[0] ?? ['row_id'];
      const headerByName = buildHeaderIndexByName(headers);

      if (cmd.kind === 'insertRow') {
        const newRow: TableRow = new Array<TableCellValue>(headers.length).fill(null);
        applyDslRowData(newRow, headers, headerByName, cmd.rowData);
        if (normalizeRowId(newRow[0]) === null) {
          newRow[0] = allocateNextRowId(sheet);
        }
        sheet.content.push(newRow);
        changes += 1;
        executed += 1;
      } else if (cmd.kind === 'updateRow') {
        const contentRowIdx = cmd.rowIndex + 1;
        const row = sheet.content[contentRowIdx];
        if (!row) continue;
        applyDslRowData(row, headers, headerByName, cmd.rowData);
        changes += 1;
        executed += 1;
      } else if (cmd.kind === 'deleteRow') {
        const contentRowIdx = cmd.rowIndex + 1;
        if (contentRowIdx >= 1 && contentRowIdx < sheet.content.length) {
          sheet.content.splice(contentRowIdx, 1);
          changes += 1;
          executed += 1;
        }
      }
    }

    return { catalog: next, changes, executed };
  }

  private async executeSqlAndDslInternal(
    capturedEpoch: EpochToken,
    statements: readonly string[],
    dslCommands: readonly ParsedDslCommand[],
    options: {
      targetSheetKeys?: readonly string[];
      messageIndex?: number;
      source: UdbV3MutationSource;
      enforceLocks: boolean;
      discardUnauthorizedTableEdits?: boolean;
    },
  ): Promise<TableSqlApplyResult> {
    return this.enqueueSessionMutation<TableSqlApplyResult>(
      capturedEpoch,
      async (): Promise<TableSqlApplyResult> => {
      const previousCatalog = this.state.catalog
        ? cloneCatalogPreservingExtras(this.state.catalog)
        : null;

      if (!previousCatalog) {
        return {
          ok: false,
          statementsExecuted: 0,
          totalChanges: 0,
          changedSheetKeys: [],
          lockedViolationsBlocked: 0,
          error: 'No table catalog is loaded for the current session.',
        };
      }

      const targetSet =
        options.targetSheetKeys && options.targetSheetKeys.length > 0
          ? new Set<string>(options.targetSheetKeys)
          : null;

      const allowedPhysicalNames = new Set<string>();
      for (const [sheetKey, physicalName] of this.physicalTableNames.entries()) {
        if (!targetSet || targetSet.has(sheetKey)) {
          allowedPhysicalNames.add(physicalName);
        }
      }

      let executableStatements: string[] = statements.slice();
      if (executableStatements.length > 0) {
        if (options.discardUnauthorizedTableEdits) {
          const kept: string[] = [];
          for (const stmt of executableStatements) {
            const stmtCheck = validateSqlTargetTables([stmt], allowedPhysicalNames);
            if (stmtCheck.valid) {
              kept.push(stmt);
            } else {
              this.logger.warn(
                `[TableDomainService] Discarded unauthorized SQL statement targeting: ${stmtCheck.unauthorizedTables.join(', ')}`,
              );
            }
          }
          executableStatements = kept;
        } else {
          const validation = validateSqlTargetTables(executableStatements, allowedPhysicalNames);
          if (!validation.valid) {
            return {
              ok: false,
              statementsExecuted: 0,
              totalChanges: 0,
              changedSheetKeys: [],
              lockedViolationsBlocked: 0,
              error: `Unauthorized or forbidden SQL target(s): ${validation.unauthorizedTables.join(', ')}`,
            };
          }
        }
      }

      if (executableStatements.length === 0 && dslCommands.length === 0) {
        return {
          ok: true,
          statementsExecuted: 0,
          totalChanges: 0,
          changedSheetKeys: [],
          lockedViolationsBlocked: 0,
          revertedLockItems: [],
        };
      }

      const { locksBySheetKey, specialIndexLocks } = this.getCurrentLockConfig();

      let statementsExecuted = 0;
      let totalChanges = 0;
      let lockedViolationsBlocked = 0;
      let revertedLockItems: readonly RevertedLockItem[] = [];
      let finalCatalog: TableCatalog;

      try {
        finalCatalog = this.sqliteEngine.transaction(() => {
          let needsRehydrate = false;

          if (executableStatements.length > 0) {
            const batchResult = this.sqliteEngine.runBatch(executableStatements);
            statementsExecuted += batchResult.statementsExecuted;
            totalChanges += batchResult.totalChanges;
          }

          let candidateCatalog = extractCatalogFromSqlite(this.sqliteEngine);

          if (dslCommands.length > 0) {
            const dslResult = this.applyDslCommandsToCatalog(
              candidateCatalog,
              dslCommands,
              targetSet ?? undefined,
            );
            candidateCatalog = dslResult.catalog;
            statementsExecuted += dslResult.executed;
            totalChanges += dslResult.changes;
            if (dslResult.changes > 0) {
              needsRehydrate = true;
            }
          }

          if (options.enforceLocks) {
            const lockCheck = enforceLocksOnCatalogDiff(
              previousCatalog,
              candidateCatalog,
              locksBySheetKey,
              specialIndexLocks,
            );
            candidateCatalog = lockCheck.catalog;
            lockedViolationsBlocked = lockCheck.violationsBlocked;
            revertedLockItems = lockCheck.revertedLockItems;
            if (lockedViolationsBlocked > 0) {
              needsRehydrate = true;
            }
          }

          const diffKeys = new Set<string>(computeChangedSheetKeys(previousCatalog, candidateCatalog));
          if (diffKeys.size > 0) {
            const sequenced = this.applySummarySequences(
              candidateCatalog,
              diffKeys,
              specialIndexLocks,
            );
            if (sequenced.updated) {
              candidateCatalog = sequenced.catalog;
              needsRehydrate = true;
            }
          }

          if (needsRehydrate) {
            hydrateCatalogToSqlite(this.sqliteEngine, candidateCatalog, { logger: this.logger });
          }

          return candidateCatalog;
        });
      } catch (error: unknown) {
        if (error instanceof StaleEpochError) {
          throw error;
        }
        return {
          ok: false,
          statementsExecuted: 0,
          totalChanges: 0,
          changedSheetKeys: [],
          lockedViolationsBlocked: 0,
          error: toErrorMessage(error),
        };
      }

      // Flight mode: hide chronicle rows consumed by a newly inserted big-summary row.
      const currentFlightState = this.getFlightModeState();
      if (currentFlightState.enabled) {
        const nextHiddenIds = getHiddenChronicleRowIdsAfterBigSummaryInsert(
          previousCatalog,
          finalCatalog,
          currentFlightState,
        );
        if (nextHiddenIds !== null) {
          await this.persistFlightModeState({
            ...currentFlightState,
            hiddenRowIds: nextHiddenIds,
          });
        }
      }

      const { commitResult, changedSheetKeys } = await this.commitCatalogAndNotify(
        capturedEpoch,
        previousCatalog,
        finalCatalog,
        options.source,
        options.messageIndex,
        true,
      );

      return {
        ok: true,
        statementsExecuted,
        totalChanges,
        changedSheetKeys,
        lockedViolationsBlocked,
        revertedLockItems,
        commitResult,
      };
    });
  }

  async executeRawSql(
    sql: string,
    options: {
      messageIndex?: number;
      source?: UdbV3MutationSource;
      enforceLocks?: boolean;
    } = {},
  ): Promise<TableSqlApplyResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();
    const normalized = normalizeSqlStructure(sql ?? '');
    const statements = splitSqlStatements(normalized);

    return this.executeSqlAndDslInternal(capturedEpoch, statements, [], {
      messageIndex: options.messageIndex,
      source: options.source ?? 'raw_sql',
      enforceLocks: options.enforceLocks !== false,
    });
  }

  async applyAiFillResponse(
    rawResponse: string,
    options: {
      targetSheetKeys?: readonly string[];
      messageIndex?: number;
      source?: UdbV3MutationSource;
      lastPairOnly?: boolean;
      discardUnauthorizedTableEdits?: boolean;
      /**
       * Explicit native tool calls from the same AI turn. Usable `table_sql`
       * submissions take precedence over prose extraction (legacy tool-turn
       * resolution); prose `<tableEdit>` remains the fallback.
       */
      toolCalls?: readonly NativeToolCallLike[];
    } = {},
  ): Promise<TableSqlApplyResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();
    const sections = this.settings?.getActiveProfile().sections;
    const lastPairOnly =
      options.lastPairOnly !== undefined
        ? options.lastPairOnly
        : sections
          ? sections['tableEditLastPairOnly'] !== false
          : true;
    const discardUnauthorizedTableEdits = resolveDiscardUnauthorizedTableEdits(
      sections,
      options.discardUnauthorizedTableEdits,
    );

    const fromTools = options.toolCalls && options.toolCalls.length > 0
      ? extractTableEditBlocksFromNativeToolCalls(options.toolCalls, rawResponse)
      : null;
    const extracted = fromTools && fromTools.rawBlocks.length > 0
      ? fromTools
      : extractTableEditBlocks(rawResponse, { lastPairOnly });
    if (extracted.rawBlocks.length === 0) {
      return {
        ok: false,
        statementsExecuted: 0,
        totalChanges: 0,
        changedSheetKeys: [],
        lockedViolationsBlocked: 0,
        error: MISSING_TABLE_EDIT_ERROR,
      };
    }

    return this.executeSqlAndDslInternal(
      capturedEpoch,
      extracted.sqlStatements,
      extracted.dslCommands,
      {
        targetSheetKeys: options.targetSheetKeys,
        messageIndex: options.messageIndex,
        source: options.source ?? 'auto_fill',
        enforceLocks: true,
        discardUnauthorizedTableEdits,
      },
    );
  }

  async insertRow(
    sheetKey: string,
    row: TableRow,
    messageIndex?: number,
  ): Promise<CommitFrameResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation(capturedEpoch, async () => {
      const previousCatalog = this.state.catalog
        ? cloneCatalogPreservingExtras(this.state.catalog)
        : null;
      if (!previousCatalog) {
        throw new TableMutationError(`Cannot insert row: catalog is empty (sheet "${sheetKey}").`);
      }

      const nextCatalog = cloneCatalogPreservingExtras(previousCatalog);
      const sheet = getSheetFromCatalog(nextCatalog, sheetKey);
      if (!sheet) {
        throw new TableMutationError(`Sheet not found: "${sheetKey}".`);
      }

      const headers = sheet.content[0] ?? ['row_id'];
      const newRow = row.slice();
      while (newRow.length < headers.length) {
        newRow.push(null);
      }
      if (normalizeRowId(newRow[0]) === null) {
        newRow[0] = allocateNextRowId(sheet);
      }
      sheet.content.push(newRow);

      const { specialIndexLocks } = this.getCurrentLockConfig();
      const sequenced = this.applySummarySequences(
        nextCatalog,
        new Set<string>([sheetKey]),
        specialIndexLocks,
      );
      const finalCatalog = sequenced.catalog;

      this.sqliteEngine.transaction(() => {
        hydrateCatalogToSqlite(this.sqliteEngine, finalCatalog, { logger: this.logger });
      });

      const currentFlightState = this.getFlightModeState();
      if (currentFlightState.enabled) {
        const nextHiddenIds = getHiddenChronicleRowIdsAfterBigSummaryInsert(
          previousCatalog,
          finalCatalog,
          currentFlightState,
        );
        if (nextHiddenIds !== null) {
          await this.persistFlightModeState({
            ...currentFlightState,
            hiddenRowIds: nextHiddenIds,
          });
        }
      }

      const { commitResult } = await this.commitCatalogAndNotify(
        capturedEpoch,
        previousCatalog,
        finalCatalog,
        'manual_crud',
        messageIndex,
        true,
      );
      return commitResult;
    });
  }

  async batchUpdateRows(
    sheetKey: string,
    updates: readonly BatchRowUpdateItem[],
    messageIndex?: number,
  ): Promise<BatchUpdateRowsResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation<BatchUpdateRowsResult>(capturedEpoch, async () => {
      const previousCatalog = this.state.catalog
        ? cloneCatalogPreservingExtras(this.state.catalog)
        : null;
      if (!previousCatalog) {
        throw new TableMutationError(`Cannot batch update rows: catalog is empty (sheet "${sheetKey}").`);
      }

      const nextCatalog = cloneCatalogPreservingExtras(previousCatalog);
      const sheet = getSheetFromCatalog(nextCatalog, sheetKey);
      const previousSheet = getSheetFromCatalog(previousCatalog, sheetKey);
      if (!sheet || !previousSheet) {
        throw new TableMutationError(`Sheet not found: "${sheetKey}".`);
      }

      // P0-12: identity locks (row/col/cell) are enforced BEFORE applying —
      // locked targets are skipped with their original values kept, never
      // overwritten (chronicle compression must not clobber locked cells).
      const { locksBySheetKey, specialIndexLocks } = this.getCurrentLockConfig();
      const bucket = normalizeLockBucket(locksBySheetKey[sheetKey], previousSheet);
      const hasLocks = !isLockBucketEmpty(bucket);
      const lockedRowIdSet = new Set<string>(bucket.rowIds);
      const lockedColNameSet = new Set<string>(bucket.colNames);
      const lockedCellKeys = new Set<string>(bucket.cells.map(([rowId, colName]) => `${rowId}\u0000${colName}`));
      const sheetNameForLocks = previousSheet.name;
      const headers = sheet.content[0] ?? ['row_id'];
      const prevHeaders = previousSheet.content[0] ?? ['row_id'];
      const rowIndexById = new Map<string, number>();
      for (let r = 1; r < sheet.content.length; r += 1) {
        const id = normalizeRowId(sheet.content[r]?.[0]);
        if (id && !rowIndexById.has(id)) {
          rowIndexById.set(id, r);
        }
      }

      const updatedRowIds: string[] = [];
      const lockedRowIds: string[] = [];
      const skippedRowIds: string[] = [];
      const revertedLockItems: RevertedLockItem[] = [];
      let lockedViolationsBlocked = 0;

      const noteLockedRow = (targetId: string): void => {
        if (!lockedRowIds.includes(targetId)) lockedRowIds.push(targetId);
      };

      let updatedCount = 0;
      for (const item of updates) {
        const targetId = String(item.rowId).trim();
        const foundIdx = rowIndexById.get(targetId);
        if (foundIdx === undefined) {
          throw new TableMutationError(`Row "${targetId}" not found in sheet "${sheetKey}".`);
        }
        const originalRow = previousSheet.content[foundIdx] ?? [];

        if (hasLocks && lockedRowIdSet.has(targetId)) {
          noteLockedRow(targetId);
          if (!skippedRowIds.includes(targetId)) skippedRowIds.push(targetId);
          lockedViolationsBlocked += 1;
          revertedLockItems.push({ sheetKey, sheetName: sheetNameForLocks, kind: 'row', target: targetId });
          continue;
        }

        const updatedRow = item.values.slice();
        if (normalizeRowId(updatedRow[0]) === null) {
          updatedRow[0] = sheet.content[foundIdx]?.[0] ?? targetId;
        }
        while (updatedRow.length < headers.length) {
          updatedRow.push(null);
        }

        let rowBlockedCells = 0;
        if (hasLocks) {
          for (let c = 1; c < headers.length; c += 1) {
            const headerRaw = headers[c];
            if (headerRaw === null || headerRaw === undefined) continue;
            const colName = String(headerRaw);
            const prevColIdx = prevHeaders.findIndex(h => h !== null && h !== undefined && String(h) === colName);
            const originalValue = prevColIdx >= 0 ? (originalRow[prevColIdx] ?? null) : (originalRow[c] ?? null);
            if (lockedColNameSet.has(colName)) {
              updatedRow[c] = originalValue;
              rowBlockedCells += 1;
              lockedViolationsBlocked += 1;
              revertedLockItems.push({ sheetKey, sheetName: sheetNameForLocks, kind: 'col', target: colName });
              noteLockedRow(targetId);
              continue;
            }
            if (lockedCellKeys.has(`${targetId}\u0000${colName}`)) {
              updatedRow[c] = originalValue;
              rowBlockedCells += 1;
              lockedViolationsBlocked += 1;
              revertedLockItems.push({ sheetKey, sheetName: sheetNameForLocks, kind: 'cell', target: `${targetId}:${colName}` });
              noteLockedRow(targetId);
            }
          }
        }

        const rowUnchanged = updatedRow.every((value, idx) => canonicalEqual(value ?? null, originalRow[idx] ?? null));
        if (hasLocks && rowBlockedCells > 0 && rowUnchanged) {
          if (!skippedRowIds.includes(targetId)) skippedRowIds.push(targetId);
          continue;
        }
        sheet.content[foundIdx] = updatedRow;
        updatedRowIds.push(targetId);
        updatedCount += 1;
      }

      // P0-09: summary sequencing on row mutations (master renumbers when
      // the special-index lock is enabled; untouched when disabled).
      const sequenced = this.applySummarySequences(
        nextCatalog,
        new Set<string>([sheetKey]),
        specialIndexLocks,
      );
      const finalCatalog = sequenced.catalog;

      if (updatedCount > 0 || sequenced.updated) {
        this.sqliteEngine.transaction(() => {
          hydrateCatalogToSqlite(this.sqliteEngine, finalCatalog, { logger: this.logger });
        });
      }

      const { commitResult } = await this.commitCatalogAndNotify(
        capturedEpoch,
        previousCatalog,
        finalCatalog,
        'manual_crud',
        messageIndex,
        true,
      );
      return {
        ...commitResult,
        updatedRowIds,
        lockedRowIds,
        skippedRowIds,
        lockedViolationsBlocked,
        revertedLockItems,
      };
    });
  }

  /** Canonical retain-layers setting for the active profile (see {@link resolveRetainRecentLayers}). */
  resolveRetainRecentLayers(): number {
    return resolveRetainRecentLayers(this.settings?.getActiveProfile().sections);
  }

  async pruneFramesBeyondRetainLayers(
    retainCount?: number,
    options: PruneFramesOptions = {},
  ): Promise<PruneFramesResult> {
    this.assertReady();
    const resolvedLimit = retainCount !== undefined && Number.isFinite(retainCount)
      ? Math.floor(retainCount)
      : this.resolveRetainRecentLayers();
    if (!Number.isFinite(resolvedLimit) || resolvedLimit <= 0) {
      return { prunedCount: 0, promotedBoundaryIndex: null };
    }
    const bufferLayers = options.bufferLayers !== undefined && Number.isFinite(options.bufferLayers)
      ? Math.max(0, Math.floor(options.bufferLayers))
      : RETAIN_RECENT_CHECKPOINT_BUFFER_LAYERS;
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation<PruneFramesResult>(
      capturedEpoch,
      async (): Promise<PruneFramesResult> => {
        const chat = this.host.getChat();
        const chatFirstMessage = chat[0];
        const chatLengthAtStart = chat.length;
        const isolationKey = this.state.isolationKey;
        if (chat.length === 0) {
          return { prunedCount: 0, promotedBoundaryIndex: null, bufferLayers };
        }

        const aiFloorIndices: number[] = [];
        for (let i = 0; i < chat.length; i += 1) {
          if (isAiFloor(chat[i])) {
            aiFloorIndices.push(i);
          }
        }
        // Legacy buffer gate: only rotate the boundary checkpoint (and
        // prune) once AI floors reach retain + buffer, instead of rewriting
        // a full snapshot + whole-chat save on every successful fill.
        const meetsBufferGate = options.force === true
          || aiFloorIndices.length >= resolvedLimit + bufferLayers;
        if (!meetsBufferGate || aiFloorIndices.length <= resolvedLimit) {
          return { prunedCount: 0, promotedBoundaryIndex: null, bufferLayers };
        }

        const boundaryMessageIndex = aiFloorIndices[aiFloorIndices.length - resolvedLimit]!;

        // Collect all frame indices in this isolation slot
        const frameIndices: number[] = [];
        for (let i = 0; i < chat.length; i += 1) {
          const envelope = getMessageEnvelope(chat[i]);
          if (!envelope || !Object.prototype.hasOwnProperty.call(envelope, isolationKey)) continue;
          const rawFrame = envelope[isolationKey];
          if (isPlainObject(rawFrame) && rawFrame['v'] === UDB_V3_FORMAT_VERSION) {
            frameIndices.push(i);
          }
        }

        const olderIndices = frameIndices.filter(idx => idx < boundaryMessageIndex);
        if (olderIndices.length === 0) {
          return { prunedCount: 0, promotedBoundaryIndex: null, bufferLayers };
        }

        // Compute the catalog state up to (and including) boundaryMessageIndex to guarantee a valid snap root.
        const replayAtBoundary = await this.persistence.loadSlot(chat, isolationKey, boundaryMessageIndex);
        this.epochGuard.assertCurrent(
          capturedEpoch,
          `pruneFramesBeyondRetainLayers superseded (epoch ${capturedEpoch}).`,
        );
        // The chat must not have changed shape while awaiting the replay:
        // floor indices computed above would no longer address the same
        // messages in a different chat.
        const chatAfterAwait = this.host.getChat();
        if (
          chatAfterAwait !== chat
          || chatAfterAwait[0] !== chatFirstMessage
          || chatAfterAwait.length !== chatLengthAtStart
        ) {
          throw new StaleEpochError(
            capturedEpoch,
            this.epochGuard.current(),
            'pruneFramesBeyondRetainLayers aborted: chat changed during boundary replay.',
          );
        }

        let promotedBoundaryIndex: number | null = null;
        if (replayAtBoundary.found && replayAtBoundary.catalog !== null) {
          const boundaryEnv = getMessageEnvelope(chat[boundaryMessageIndex]);
          const existingBoundaryFrame = boundaryEnv?.[isolationKey];
          const alreadySnap =
            isPlainObject(existingBoundaryFrame) &&
            existingBoundaryFrame['v'] === UDB_V3_FORMAT_VERSION &&
            existingBoundaryFrame['kind'] === 'snap';

          if (!alreadySnap) {
            this.commitSlotWithHostMeta(
              chat,
              boundaryMessageIndex,
              isolationKey,
              replayAtBoundary.catalog,
              {
                source: 'system',
                forceSnapshot: true,
                skipIfUnchanged: false,
              },
            );
            promotedBoundaryIndex = boundaryMessageIndex;
          }
        }

        let prunedCount = 0;
        for (const idx of olderIndices) {
          const msg = chat[idx];
          const envelope = getMessageEnvelope(msg);
          if (!envelope || !Object.prototype.hasOwnProperty.call(envelope, isolationKey)) continue;
          delete envelope[isolationKey];
          if (msg && Object.keys(envelope).length === 0) {
            delete msg[UDB_V3_MESSAGE_FIELD];
          }
          prunedCount += 1;
        }

        if (prunedCount > 0 || promotedBoundaryIndex !== null) {
          await this.host.saveChat();
        }

        // Keep the session watermark pointing at a surviving frame: when a
        // new boundary snapshot was promoted, advance
        // `lastFrameMessageIndex` past it instead of leaving it aimed at a
        // frame that may have just been pruned.
        if (promotedBoundaryIndex !== null && this.epochGuard.isCurrent(capturedEpoch) && !this.disposed) {
          const existing = this.state.lastFrameMessageIndex;
          this.state = {
            ...this.state,
            lastFrameMessageIndex: existing === null
              ? promotedBoundaryIndex
              : Math.max(existing, promotedBoundaryIndex),
          };
        }

        return { prunedCount, promotedBoundaryIndex, bufferLayers };
      },
    );
  }

  async updateRow(
    sheetKey: string,
    rowId: string,
    values: readonly TableCellValue[],
    messageIndex?: number,
  ): Promise<CommitFrameResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation(capturedEpoch, async () => {
      const previousCatalog = this.state.catalog
        ? cloneCatalogPreservingExtras(this.state.catalog)
        : null;
      if (!previousCatalog) {
        throw new TableMutationError(`Cannot update row: catalog is empty (sheet "${sheetKey}").`);
      }

      const nextCatalog = cloneCatalogPreservingExtras(previousCatalog);
      const sheet = getSheetFromCatalog(nextCatalog, sheetKey);
      if (!sheet) {
        throw new TableMutationError(`Sheet not found: "${sheetKey}".`);
      }

      const targetId = String(rowId).trim();
      let foundIdx = -1;
      for (let r = 1; r < sheet.content.length; r += 1) {
        if (normalizeRowId(sheet.content[r]?.[0]) === targetId) {
          foundIdx = r;
          break;
        }
      }
      if (foundIdx === -1) {
        throw new TableMutationError(`Row "${targetId}" not found in sheet "${sheetKey}".`);
      }

      const headers = sheet.content[0] ?? ['row_id'];
      const updatedRow = values.slice();
      if (normalizeRowId(updatedRow[0]) === null) {
        updatedRow[0] = sheet.content[foundIdx]?.[0] ?? targetId;
      }
      while (updatedRow.length < headers.length) {
        updatedRow.push(null);
      }
      sheet.content[foundIdx] = updatedRow;

      // P0-09: renumber summary index on row mutation when lock-enabled.
      const { specialIndexLocks: updateSpecialLocks } = this.getCurrentLockConfig();
      const sequencedUpdate = this.applySummarySequences(
        nextCatalog,
        new Set<string>([sheetKey]),
        updateSpecialLocks,
      );
      const finalUpdateCatalog = sequencedUpdate.catalog;

      this.sqliteEngine.transaction(() => {
        hydrateCatalogToSqlite(this.sqliteEngine, finalUpdateCatalog, { logger: this.logger });
      });

      const { commitResult } = await this.commitCatalogAndNotify(
        capturedEpoch,
        previousCatalog,
        finalUpdateCatalog,
        'manual_crud',
        messageIndex,
        true,
      );
      return commitResult;
    });
  }

  async deleteRow(
    sheetKey: string,
    rowId: string,
    messageIndex?: number,
  ): Promise<CommitFrameResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation(capturedEpoch, async () => {
      const previousCatalog = this.state.catalog
        ? cloneCatalogPreservingExtras(this.state.catalog)
        : null;
      if (!previousCatalog) {
        throw new TableMutationError(`Cannot delete row: catalog is empty (sheet "${sheetKey}").`);
      }

      const nextCatalog = cloneCatalogPreservingExtras(previousCatalog);
      const sheet = getSheetFromCatalog(nextCatalog, sheetKey);
      if (!sheet) {
        throw new TableMutationError(`Sheet not found: "${sheetKey}".`);
      }

      const targetId = String(rowId).trim();
      let foundIdx = -1;
      for (let r = 1; r < sheet.content.length; r += 1) {
        if (normalizeRowId(sheet.content[r]?.[0]) === targetId) {
          foundIdx = r;
          break;
        }
      }
      if (foundIdx === -1) {
        throw new TableMutationError(`Row "${targetId}" not found in sheet "${sheetKey}".`);
      }

      sheet.content.splice(foundIdx, 1);

      // P0-09: renumber summary index after deletion when lock-enabled.
      const { specialIndexLocks: deleteSpecialLocks } = this.getCurrentLockConfig();
      const sequencedDelete = this.applySummarySequences(
        nextCatalog,
        new Set<string>([sheetKey]),
        deleteSpecialLocks,
      );
      const finalDeleteCatalog = sequencedDelete.catalog;

      this.sqliteEngine.transaction(() => {
        hydrateCatalogToSqlite(this.sqliteEngine, finalDeleteCatalog, { logger: this.logger });
      });

      const { commitResult } = await this.commitCatalogAndNotify(
        capturedEpoch,
        previousCatalog,
        finalDeleteCatalog,
        'manual_crud',
        messageIndex,
        true,
      );
      return commitResult;
    });
  }

  async upsertSheet(
    sheetKey: string,
    sheet: TableSheet,
    messageIndex?: number,
  ): Promise<CommitFrameResult> {
    this.assertReady();
    if (!isSheetKey(sheetKey)) {
      throw new TableMutationError(`Invalid sheetKey "${sheetKey}": must start with "sheet_".`);
    }
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation(capturedEpoch, async () => {
      const previousCatalog = this.state.catalog
        ? cloneCatalogPreservingExtras(this.state.catalog)
        : null;
      const nextCatalog = previousCatalog
        ? cloneCatalogPreservingExtras(previousCatalog)
        : createDefaultEmptyCatalog();

      const clonedSheet = cloneSheetPreservingExtras(sheet);
      if (!Array.isArray(clonedSheet.content) || clonedSheet.content.length === 0) {
        const fallback = createEmptySheet({
          uid: clonedSheet.uid,
          name: clonedSheet.name,
          orderNo: clonedSheet.orderNo,
          ddl: clonedSheet.sourceData.ddl,
        });
        clonedSheet.content = fallback.content;
      }
      nextCatalog[sheetKey] = clonedSheet;

      // NOTE: upsertSheet is a definitions/seed write path — visualizer
      // "save" applies summary sequencing explicitly on its draft when the
      // lock is toggled on. Generic upserts (template seeding, dormant
      // wake) must not renumber here; row mutations/AI updates below do.

      this.sqliteEngine.transaction(() => {
        hydrateCatalogToSqlite(this.sqliteEngine, nextCatalog, { logger: this.logger });
      });

      const { commitResult } = await this.commitCatalogAndNotify(
        capturedEpoch,
        previousCatalog,
        nextCatalog,
        'manual_crud',
        messageIndex,
        true,
      );
      return commitResult;
    });
  }

  async dropSheet(
    sheetKey: string,
    messageIndex?: number,
  ): Promise<CommitFrameResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation(capturedEpoch, async () => {
      const previousCatalog = this.state.catalog
        ? cloneCatalogPreservingExtras(this.state.catalog)
        : null;
      if (!previousCatalog || !getSheetFromCatalog(previousCatalog, sheetKey)) {
        throw new TableMutationError(`Sheet not found: "${sheetKey}".`);
      }

      const nextCatalog = cloneCatalogPreservingExtras(previousCatalog);
      delete nextCatalog[sheetKey];

      this.sqliteEngine.transaction(() => {
        hydrateCatalogToSqlite(this.sqliteEngine, nextCatalog, { logger: this.logger });
      });

      const { commitResult } = await this.commitCatalogAndNotify(
        capturedEpoch,
        previousCatalog,
        nextCatalog,
        'manual_crud',
        messageIndex,
        true,
      );
      return commitResult;
    });
  }

  async repairCurrentCatalog(messageIndex?: number): Promise<RepairCatalogResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation<RepairCatalogResult>(
      capturedEpoch,
      async (): Promise<RepairCatalogResult> => {
      const previousCatalog = this.state.catalog
        ? cloneCatalogPreservingExtras(this.state.catalog)
        : null;
      if (!previousCatalog) {
        return { repairs: [] };
      }

      const { catalog: repairedCatalog, repairs } = repairCatalogIntegrity(previousCatalog);
      if (repairs.length === 0) {
        return { repairs: [] };
      }

      this.sqliteEngine.transaction(() => {
        hydrateCatalogToSqlite(this.sqliteEngine, repairedCatalog, { logger: this.logger });
      });

      const { commitResult } = await this.commitCatalogAndNotify(
        capturedEpoch,
        previousCatalog,
        repairedCatalog,
        'system',
        messageIndex,
        true,
      );
      return { repairs, commitResult };
    });
  }

  async deleteDataInFloorRange(
    startFloor: number,
    endFloor: number,
    targetSheetKeys?: readonly string[],
  ): Promise<DeleteFloorRangeResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation<DeleteFloorRangeResult>(
      capturedEpoch,
      async (): Promise<DeleteFloorRangeResult> => {
        const chat = this.host.getChat();
        const isolationKey = this.state.isolationKey;
        const chatId = this.state.chatId;
        const previousCatalog = this.state.catalog
          ? cloneCatalogPreservingExtras(this.state.catalog)
          : null;

        const normStart = Math.max(1, Math.floor(Math.min(startFloor, endFloor)));
        const normEnd = Math.max(normStart, Math.floor(Math.max(startFloor, endFloor)));
        const targetSet =
          targetSheetKeys && targetSheetKeys.length > 0
            ? new Set<string>(targetSheetKeys)
            : null;

        const aiFloorByMsg = buildAiFloorIndexMap(chat);
        let removedFrames = 0;
        let modifiedFrames = 0;
        let originalCatalog: TableCatalog | null = null;
        let survivingCatalog: TableCatalog | null = null;
        let sawDeletedSnap = false;

        const seedShellsForDelta = (
          base: TableCatalog,
          delta: UdbV3DeltaPayload,
          referenceCatalog: TableCatalog | null,
        ): TableCatalog => {
          if (!referenceCatalog || !delta.sheets || delta.sheets.length === 0) {
            return base;
          }
          let cloned: TableCatalog | null = null;
          for (const sheetDelta of delta.sheets) {
            const targetKey = sheetDelta.sheetKey;
            if (!isSheetKey(targetKey)) continue;
            const currentEntry = (cloned ?? base)[targetKey];
            if (currentEntry && typeof currentEntry === 'object' && 'content' in currentEntry) {
              continue;
            }
            const refSheet = getSheetFromCatalog(referenceCatalog, targetKey);
            if (!refSheet) continue;
            if (!cloned) {
              cloned = cloneCatalogPreservingExtras(base);
            }
            const shell = cloneSheetPreservingExtras(refSheet);
            shell.content = [refSheet.content[0] ? refSheet.content[0].slice() : ['row_id']];
            cloned[targetKey] = shell;
          }
          return cloned ?? base;
        };

        for (let i = 0; i < chat.length; i += 1) {
          const message = chat[i];
          const envelope = getMessageEnvelope(message);
          if (!envelope || !Object.prototype.hasOwnProperty.call(envelope, isolationKey)) {
            continue;
          }
          const rawFrame = envelope[isolationKey];
          if (!isPlainObject(rawFrame) || rawFrame['v'] !== UDB_V3_FORMAT_VERSION) {
            continue;
          }
          const frame = deepCloneValue(rawFrame) as unknown as UdbV3SlotFrame;

          // Keep original replay state so promoted deltas can seed empty sheet shells
          // without resurrecting rows from deleted floors.
          if (frame.kind === 'snap') {
            originalCatalog = decodeCatalogCompact(frame.catalog);
          } else if (originalCatalog) {
            try {
              originalCatalog = applyDeltaToCatalog(originalCatalog, frame.delta);
            } catch {
              // Keep last known originalCatalog on malformed historical deltas.
            }
          }

          const aiFloor = aiFloorByMsg.get(i);
          const inRange = aiFloor !== undefined && aiFloor >= normStart && aiFloor <= normEnd;

          if (inRange) {
            if (!targetSet) {
              if (frame.kind === 'snap') {
                sawDeletedSnap = true;
              }
              delete envelope[isolationKey];
              if (Object.keys(envelope).length === 0 && message) {
                delete message[UDB_V3_MESSAGE_FIELD];
              }
              removedFrames += 1;
              continue;
            }

            if (frame.kind === 'delta') {
              const filteredDelta: {
                sheets?: NonNullable<UdbV3DeltaPayload['sheets']>;
                addedSheets?: NonNullable<UdbV3DeltaPayload['addedSheets']>;
                droppedSheetKeys?: NonNullable<UdbV3DeltaPayload['droppedSheetKeys']>;
                matePatch?: UdbV3DeltaPayload['matePatch'];
              } = {};
              if (frame.delta.sheets) {
                const kept = frame.delta.sheets.filter(s => !targetSet.has(s.sheetKey));
                if (kept.length > 0) filteredDelta.sheets = kept;
              }
              if (frame.delta.addedSheets) {
                const kept = frame.delta.addedSheets.filter(s => !targetSet.has(s.sheetKey));
                if (kept.length > 0) filteredDelta.addedSheets = kept;
              }
              if (frame.delta.droppedSheetKeys) {
                const kept = frame.delta.droppedSheetKeys.filter(k => !targetSet.has(k));
                if (kept.length > 0) filteredDelta.droppedSheetKeys = kept;
              }
              if (frame.delta.matePatch !== undefined) {
                filteredDelta.matePatch = frame.delta.matePatch;
              }

              if (isEmptyDeltaPayload(filteredDelta) && !frame.vectorMirror) {
                delete envelope[isolationKey];
                if (Object.keys(envelope).length === 0 && message) {
                  delete message[UDB_V3_MESSAGE_FIELD];
                }
                removedFrames += 1;
              } else {
                const filteredChanged = frame.changedSheetKeys?.filter(k => !targetSet.has(k));
                const nextFrame: UdbV3SlotFrame = sawDeletedSnap
                  ? {
                      v: UDB_V3_FORMAT_VERSION,
                      seq: frame.seq,
                      createdAt: frame.createdAt,
                      source: frame.source,
                      kind: 'snap',
                      catalog: encodeCatalogCompact(
                        applyDeltaToCatalog(
                          seedShellsForDelta(
                            survivingCatalog ?? createDefaultEmptyCatalog(),
                            filteredDelta,
                            originalCatalog,
                          ),
                          filteredDelta,
                        ),
                      ),
                      ...(filteredChanged && filteredChanged.length > 0
                        ? { changedSheetKeys: filteredChanged }
                        : {}),
                      ...(frame.vectorMirror ? { vectorMirror: frame.vectorMirror } : {}),
                    }
                  : {
                      v: UDB_V3_FORMAT_VERSION,
                      seq: frame.seq,
                      createdAt: frame.createdAt,
                      source: frame.source,
                      kind: 'delta',
                      delta: filteredDelta,
                      ...(filteredChanged && filteredChanged.length > 0
                        ? { changedSheetKeys: filteredChanged }
                        : {}),
                      ...(frame.vectorMirror ? { vectorMirror: frame.vectorMirror } : {}),
                    };
                envelope[isolationKey] = nextFrame;
                if (nextFrame.kind === 'snap') {
                  survivingCatalog = decodeCatalogCompact(nextFrame.catalog);
                  sawDeletedSnap = false;
                } else if (survivingCatalog) {
                  survivingCatalog = applyDeltaToCatalog(survivingCatalog, nextFrame.delta);
                }
                modifiedFrames += 1;
              }
              continue;
            }

            // Snapshot frame inside range with targetSheetKeys: keep non-target sheets from this
            // snap and revert target sheets to their pre-range state from `survivingCatalog`.
            const keptSheets = frame.catalog.sheets.filter(s => !targetSet.has(s.sheetKey));
            for (const targetKey of targetSet) {
              if (survivingCatalog) {
                const priorCompact = buildCompactSheetFromCatalogSheet(targetKey, survivingCatalog);
                if (priorCompact) {
                  keptSheets.push(priorCompact);
                }
              }
            }
            const nextCatalogCompact: UdbV3CompactCatalog = {
              mate: frame.catalog.mate,
              sheets: keptSheets,
            };
            const decoded = decodeCatalogCompact(nextCatalogCompact);
            const nextFrame: UdbV3SlotFrame = {
              v: UDB_V3_FORMAT_VERSION,
              seq: frame.seq,
              createdAt: frame.createdAt,
              source: frame.source,
              kind: 'snap',
              catalog: nextCatalogCompact,
              ...(frame.vectorMirror ? { vectorMirror: frame.vectorMirror } : {}),
            };
            envelope[isolationKey] = nextFrame;
            survivingCatalog = decoded;
            sawDeletedSnap = false;
            modifiedFrames += 1;
            continue;
          }

          // Frame strictly outside [normStart, normEnd]: preserve it and promote delta -> snap
          // only if an earlier snapshot was deleted so replay never orphans this frame.
          if (frame.kind === 'snap') {
            survivingCatalog = decodeCatalogCompact(frame.catalog);
            sawDeletedSnap = false;
          } else {
            const rawBase = survivingCatalog ?? createDefaultEmptyCatalog();
            const base = sawDeletedSnap
              ? seedShellsForDelta(rawBase, frame.delta, originalCatalog)
              : rawBase;
            let applied: TableCatalog;
            try {
              applied = applyDeltaToCatalog(base, frame.delta);
            } catch {
              applied = base;
            }
            if (sawDeletedSnap) {
              const promotedFrame: UdbV3SlotFrame = {
                v: UDB_V3_FORMAT_VERSION,
                seq: frame.seq,
                createdAt: frame.createdAt,
                source: frame.source,
                kind: 'snap',
                catalog: encodeCatalogCompact(applied),
                ...(frame.changedSheetKeys ? { changedSheetKeys: frame.changedSheetKeys } : {}),
                ...(frame.vectorMirror ? { vectorMirror: frame.vectorMirror } : {}),
              };
              envelope[isolationKey] = promotedFrame;
              sawDeletedSnap = false;
              modifiedFrames += 1;
            }
            survivingCatalog = applied;
          }
        }

        if (removedFrames === 0 && modifiedFrames === 0) {
          return {
            ok: true,
            removedFrames: 0,
            modifiedFrames: 0,
            changedSheetKeys: [],
            catalog: this.getCatalog(),
          };
        }

        // If this deletion removed the slot's last v3 frame, tombstone the
        // slot so the read-only legacy fallback cannot resurrect the very
        // data the user just deleted on reload.
        {
          let hasRemainingFrame = false;
          for (const message of chat) {
            const envelope = getMessageEnvelope(message);
            if (envelope && Object.prototype.hasOwnProperty.call(envelope, isolationKey)) {
              hasRemainingFrame = true;
              break;
            }
          }
          if (!hasRemainingFrame) {
            try {
              this.persistence.suppressLegacySlot(chat, isolationKey);
            } catch (error: unknown) {
              this.logger.warn(
                `[TableDomainService] Failed tombstoning cleared slot after range delete: ${toErrorMessage(error)}`,
              );
            }
          }
        }

        const replayed = await this.persistence.loadSlot(chat, isolationKey);
        this.epochGuard.assertCurrent(
          capturedEpoch,
          `deleteDataInFloorRange superseded (epoch ${capturedEpoch}).`,
        );

        let nextCatalog: TableCatalog | null = null;
        if (replayed.found && replayed.catalog !== null) {
          nextCatalog = replayed.catalog;
          this.sqliteEngine.transaction(() => {
            hydrateCatalogToSqlite(this.sqliteEngine, nextCatalog!, { logger: this.logger });
          });
          this.physicalTableNames = resolvePhysicalTableNames(nextCatalog);
        } else {
          this.sqliteEngine.close();
          await this.sqliteEngine.open();
          this.physicalTableNames = new Map();
        }

        const persisted = await this.host.saveChat();
        const changedSheetKeys = nextCatalog
          ? computeChangedSheetKeys(previousCatalog, nextCatalog)
          : previousCatalog
            ? getSortedSheets(previousCatalog).map(s => s.sheetKey)
            : [];

        if (this.epochGuard.isCurrent(capturedEpoch) && !this.disposed) {
          this.state = {
            ...this.state,
            origin: replayed.source,
            catalog: nextCatalog ? cloneCatalogPreservingExtras(nextCatalog) : null,
            lastFrameMessageIndex: replayed.lastFrameMessageIndex,
            warnings: replayed.warnings.slice(),
          };
          this.emitTableUpdated({
            chatId,
            isolationKey,
            epoch: capturedEpoch,
            persisted,
            source: 'system',
            changedSheetKeys,
            catalog: nextCatalog
              ? cloneCatalogPreservingExtras(nextCatalog)
              : createDefaultEmptyCatalog(),
          });
        }

        return {
          ok: true,
          removedFrames,
          modifiedFrames,
          changedSheetKeys,
          catalog: nextCatalog ? cloneCatalogPreservingExtras(nextCatalog) : null,
        };
      },
    );
  }

  async purgeChatData(): Promise<PurgeChatDataResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation<PurgeChatDataResult>(
      capturedEpoch,
      async (): Promise<PurgeChatDataResult> => {
        const chat = this.host.getChat();
        const isolationKey = this.state.isolationKey;
        const chatId = this.state.chatId;
        const previousCatalog = this.state.catalog
          ? cloneCatalogPreservingExtras(this.state.catalog)
          : null;

        // Tombstone first: after frames/meta are cleared, the legacy
        // read-only fallback must not resurrect pre-v3 data on reload. The
        // tombstone also lives in a dedicated `chat[0]` field, so it
        // survives the meta deletion below. A fresh v3 write clears it.
        try {
          this.persistence.suppressLegacySlot(chat, isolationKey);
        } catch (error: unknown) {
          this.logger.warn(
            `[TableDomainService] Failed tombstoning purged slot: ${toErrorMessage(error)}`,
          );
        }

        let clearedFrames = 0;
        for (const message of chat) {
          const envelope = getMessageEnvelope(message);
          if (!envelope || !Object.prototype.hasOwnProperty.call(envelope, isolationKey)) {
            continue;
          }
          delete envelope[isolationKey];
          if (Object.keys(envelope).length === 0) {
            delete message[UDB_V3_MESSAGE_FIELD];
          }
          clearedFrames += 1;
        }

        let clearedMeta = false;
        const existingMeta = this.metaStore.readChatMeta(chat);
        if (existingMeta) {
          const nextScoped = { ...existingMeta.scopedConfigs };
          const nextGuides = { ...existingMeta.sheetGuides };
          const hadScoped = Object.prototype.hasOwnProperty.call(nextScoped, isolationKey);
          const hadGuide = Object.prototype.hasOwnProperty.call(nextGuides, isolationKey);
          const hadTag = existingMeta.isolationTags.includes(isolationKey);
          if (hadScoped) delete nextScoped[isolationKey];
          if (hadGuide) delete nextGuides[isolationKey];
          const nextTags = existingMeta.isolationTags.filter(tag => tag !== isolationKey);

          if (hadScoped || hadGuide || hadTag) {
            clearedMeta = true;
            if (
              Object.keys(nextScoped).length === 0
              && Object.keys(nextGuides).length === 0
              && nextTags.length === 0
              && chat[0]
            ) {
              delete chat[0][UDB_V3_CHAT_META_FIELD];
              this.chatMeta = null;
              this.chatMetaFirstMessage = null;
            } else {
              const updatedMeta: UdbV3ChatMeta = {
                ...existingMeta,
                updatedAt: this.clock.now(),
                isolationTags: nextTags,
                scopedConfigs: nextScoped,
                sheetGuides: nextGuides,
              };
              this.metaStore.writeChatMeta(chat, updatedMeta);
              this.chatMeta = deepCloneValue(updatedMeta);
              this.chatMetaFirstMessage = chat[0] ?? null;
            }
          }
        }

        // Remove any legacy profile-level flight mirror for this isolation
        // key (written by older builds). Reads no longer consult the
        // profile, but purging must not leave a stale cross-chat copy.
        if (this.settings) {
          const activeIso = this.settings.getActiveIsolationCode();
          await this.settings.withWrite(draft => {
            const profile = draft.profiles[activeIso];
            if (!profile) return;
            const mirror = profile.sections[FLIGHT_MODE_META_FIELD];
            if (isPlainObject(mirror) && Object.prototype.hasOwnProperty.call(mirror, isolationKey)) {
              const nextMirror = { ...mirror };
              delete nextMirror[isolationKey];
              profile.sections[FLIGHT_MODE_META_FIELD] = nextMirror;
            }
          }).catch((err: unknown): void => {
            this.logger.warn(
              `[TableDomainService] Failed clearing legacy flight profile mirror on purge: ${toErrorMessage(err)}`,
            );
          });
        }

        this.sqliteEngine.close();
        await this.sqliteEngine.open();

        // P0-02: after purge, reset to a fresh header-only template catalog
        // (master's post-clear initialization) instead of a null catalog —
        // memory + SQLite are ready for immediate fill again. The purged
        // slot tombstone above still suppresses legacy resurrection; only
        // the template shell is materialized, in memory/SQLite only.
        let resetCatalog: TableCatalog | null = null;
        try {
          resetCatalog = this.buildInitialCatalogFromTemplate();
          this.sqliteEngine.transaction(() => {
            hydrateCatalogToSqlite(this.sqliteEngine, resetCatalog!, { logger: this.logger });
          });
        } catch (error: unknown) {
          this.logger.warn(
            `[TableDomainService] Failed materializing post-purge template catalog: ${toErrorMessage(error)}`,
          );
          resetCatalog = null;
        }
        this.physicalTableNames = resetCatalog ? resolvePhysicalTableNames(resetCatalog) : new Map();

        const changedSheetKeys = previousCatalog
          ? getSortedSheets(previousCatalog).map(s => s.sheetKey)
          : [];
        const persisted = await this.host.saveChat();

        if (this.epochGuard.isCurrent(capturedEpoch) && !this.disposed) {
          this.state = {
            ...this.state,
            origin: 'empty',
            catalog: resetCatalog ? cloneCatalogPreservingExtras(resetCatalog) : null,
            lastFrameMessageIndex: null,
            warnings: [],
          };
          this.emitTableUpdated({
            chatId,
            isolationKey,
            epoch: capturedEpoch,
            persisted,
            source: 'system',
            changedSheetKeys,
            catalog: resetCatalog ? cloneCatalogPreservingExtras(resetCatalog) : createDefaultEmptyCatalog(),
          });
        }

        return {
          ok: true,
          clearedFrames,
          clearedMeta,
          persisted,
        };
      },
    );
  }

  async applyTemplateCatalog(
    templateCatalog: TableCatalog,
    options: ApplyTemplateCatalogOptions = {},
  ): Promise<ApplyTemplateCatalogResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation<ApplyTemplateCatalogResult>(
      capturedEpoch,
      async (): Promise<ApplyTemplateCatalogResult> => {
        const preserveExistingRows = options.preserveExistingRows !== false;
        const previousCatalog = this.state.catalog
          ? cloneCatalogPreservingExtras(this.state.catalog)
          : null;

        let nextCatalog: TableCatalog = {
          mate: deepCloneValue(
            templateCatalog.mate ?? previousCatalog?.mate ?? createDefaultEmptyCatalog().mate,
          ),
        };

        const claimedExistingKeys = new Set<string>();
        const existingSheets = previousCatalog ? getSortedSheets(previousCatalog) : [];
        const addedSheets: string[] = [];
        const updatedSheets: string[] = [];
        const hiddenTailColumns: { sheetKey: string; columnName: string }[] = [];
        let preservedRowCount = 0;

        for (const { sheetKey, sheet: tplSheet } of getSortedSheets(templateCatalog)) {
          const clonedSheet = cloneSheetPreservingExtras(tplSheet);
          if (!Array.isArray(clonedSheet.content) || clonedSheet.content.length === 0) {
            clonedSheet.content = [['row_id']];
          }
          const targetHeaders = clonedSheet.content[0] ?? ['row_id'];
          const templateSeedRows = clonedSheet.content.slice(1);

          let matchedExisting: { sheetKey: string; sheet: TableSheet } | null = null;
          if (previousCatalog) {
            const direct = getSheetFromCatalog(previousCatalog, sheetKey);
            if (direct && !claimedExistingKeys.has(sheetKey)) {
              matchedExisting = { sheetKey, sheet: direct };
            } else {
              const targetCanonName = canonicalizeDisplayName(tplSheet.name);
              if (targetCanonName) {
                const byName = existingSheets.find(
                  item =>
                    !claimedExistingKeys.has(item.sheetKey)
                    && canonicalizeDisplayName(item.sheet.name) === targetCanonName,
                );
                if (byName) {
                  matchedExisting = byName;
                }
              }
            }
          }

          if (matchedExisting) {
            claimedExistingKeys.add(matchedExisting.sheetKey);
            updatedSheets.push(sheetKey);
            if (preserveExistingRows) {
              const existingHeaders = matchedExisting.sheet.content[0] ?? ['row_id'];
              const existingRows = matchedExisting.sheet.content.slice(1);
              if (existingRows.length > 0) {
                const alignedRows = alignRowsToTargetHeaders(
                  existingHeaders,
                  existingRows,
                  targetHeaders,
                );
                // P0-22: old columns the new template no longer declares are
                // preserved as hidden TAIL columns (values intact, listed in
                // `sourceData.hiddenPhysicalColumns` so 休眠数据 can wake
                // them) instead of being silently dropped with the rows.
                const targetCanon = new Set<string>();
                for (let c = 1; c < targetHeaders.length; c += 1) {
                  const canon = canonicalizeDisplayName(targetHeaders[c]);
                  if (canon) targetCanon.add(canon);
                }
                const takenNames = new Set<string>(
                  targetHeaders.map(h => (h === null || h === undefined ? '' : String(h).trim())),
                );
                const unmatchedCols: { srcIdx: number; name: string }[] = [];
                for (let c = 1; c < existingHeaders.length; c += 1) {
                  const rawName = existingHeaders[c];
                  const name = rawName === null || rawName === undefined ? '' : String(rawName).trim();
                  if (!name) continue;
                  const canon = canonicalizeDisplayName(name);
                  if (!canon || targetCanon.has(canon)) continue;
                  let finalName = name;
                  let suffix = 2;
                  while (takenNames.has(finalName)) {
                    finalName = `${name}_${suffix}`;
                    suffix += 1;
                  }
                  takenNames.add(finalName);
                  unmatchedCols.push({ srcIdx: c, name: finalName });
                }
                if (unmatchedCols.length > 0) {
                  for (let r = 0; r < alignedRows.length; r += 1) {
                    for (const col of unmatchedCols) {
                      alignedRows[r]!.push(existingRows[r]?.[col.srcIdx] ?? null);
                    }
                  }
                  const extendedHeaders = [
                    ...targetHeaders.slice(),
                    ...unmatchedCols.map(col => col.name),
                  ];
                  clonedSheet.content = [extendedHeaders, ...alignedRows];
                  for (const col of unmatchedCols) {
                    hiddenTailColumns.push({ sheetKey, columnName: col.name });
                  }
                  const existingHidden = clonedSheet.sourceData.hiddenPhysicalColumns ?? [];
                  const mergedHidden = existingHidden.slice();
                  for (const col of unmatchedCols) {
                    if (!mergedHidden.includes(col.name)) mergedHidden.push(col.name);
                  }
                  clonedSheet.sourceData.hiddenPhysicalColumns = mergedHidden;
                } else {
                  clonedSheet.content = [targetHeaders.slice(), ...alignedRows];
                }
                preservedRowCount += alignedRows.length;
              } else {
                clonedSheet.content = [targetHeaders.slice(), ...templateSeedRows];
              }
            }
          } else {
            addedSheets.push(sheetKey);
          }

          nextCatalog[sheetKey] = clonedSheet;
        }

        // P0-09: renumber summary index on template-save when lock-enabled.
        {
          const { specialIndexLocks: templateSpecialLocks } = this.getCurrentLockConfig();
          const sequencedTemplate = this.applySummarySequences(
            nextCatalog,
            new Set<string>(getSortedSheets(nextCatalog).map(entry => entry.sheetKey)),
            templateSpecialLocks,
          );
          nextCatalog = sequencedTemplate.catalog;
        }

        // P0-22: previous sheets the new template does not include become
        // dormant — their last known snapshot is preserved in chat meta
        // (below) so 休眠数据 can inspect/wake them accurately.
        const dormantSheetKeys = existingSheets
          .filter(entry => !claimedExistingKeys.has(entry.sheetKey))
          .map(entry => entry.sheetKey);

        this.sqliteEngine.transaction(() => {
          hydrateCatalogToSqlite(this.sqliteEngine, nextCatalog, { logger: this.logger });
        });

        const chat = this.host.getChat();
        const targetIndex = this.resolveTargetMessageIndex(options.messageIndex);
        const isolationKey = this.state.isolationKey;
        const chatId = this.state.chatId;
        const changedSheetKeys = computeChangedSheetKeys(previousCatalog, nextCatalog);

        const commitResult = this.commitSlotWithHostMeta(
          chat,
          targetIndex,
          isolationKey,
          nextCatalog,
          {
            source: 'template_assistant',
            previousCatalog,
            forceSnapshot: true,
            skipIfUnchanged: false,
          },
        );

        const guide = buildSheetGuideFromCatalog(nextCatalog, this.clock.now());
        this.metaStore.setSheetGuide(chat, isolationKey, guide);

        // P0-22: write the pre-switch history archive (`templateArchives`,
        // read by "恢复历史模板归档") and dormant snapshots for sheets the new
        // template excludes, into this chat's scoped config BEFORE the save
        // below persists them. The archived catalog is the previous live
        // catalog captured at switch start — an exact, lossless snapshot.
        let archivedPreviousCatalog = false;
        if (previousCatalog && existingSheets.length > 0) {
          try {
            const archivedAt = this.clock.now();
            const scoped = this.metaStore.getScopedConfig(chat, isolationKey) ?? {};
            const prevArchives = Array.isArray(scoped['templateArchives'])
              ? (scoped['templateArchives'] as unknown[])
              : [];
            const entry: Record<string, unknown> = {
              label: `历史模板归档 ${prevArchives.length + 1}`,
              presetName: '',
              archivedAt,
              createdAt: archivedAt,
              reason: 'template_switch',
              catalog: deepCloneValue(previousCatalog),
              templateJson: JSON.stringify(previousCatalog),
              previousSheetKeys: existingSheets.map(entry2 => entry2.sheetKey),
              droppedSheetKeys: dormantSheetKeys.slice(),
              dormantSheetKeys: dormantSheetKeys.slice(),
              hiddenTailColumns: hiddenTailColumns.map(col => ({ ...col })),
            };
            const nextArchives = [...prevArchives, entry].slice(-20);

            const prevDormantRaw = scoped['dormantSheets'];
            const nextDormant: Record<string, unknown> = isPlainObject(prevDormantRaw)
              ? { ...(prevDormantRaw as Record<string, unknown>) }
              : {};
            for (const dormantKey of dormantSheetKeys) {
              const dormantSheet = getSheetFromCatalog(previousCatalog, dormantKey);
              if (!dormantSheet) continue;
              nextDormant[dormantKey] = {
                sheetKey: dormantKey,
                name: dormantSheet.name,
                sheet: deepCloneValue(dormantSheet),
                droppedAt: archivedAt,
                messageIndex: targetIndex,
                reason: 'template_switch',
              };
            }
            // Sheets re-included by the new template leave the dormant registry.
            for (const { sheetKey: liveKey } of getSortedSheets(nextCatalog)) {
              delete nextDormant[liveKey];
            }

            this.metaStore.setScopedConfig(chat, isolationKey, {
              ...scoped,
              templateArchives: nextArchives,
              dormantSheets: nextDormant,
              dormantSheetSnapshots: nextDormant,
            });
            archivedPreviousCatalog = true;
          } catch (error: unknown) {
            this.logger.warn(
              `[TableDomainService] Failed writing template history archive: ${toErrorMessage(error)}`,
            );
          }
        }
        this.refreshChatMeta(chat);

        this.epochGuard.assertCurrent(
          capturedEpoch,
          `applyTemplateCatalog aborted before save (epoch ${capturedEpoch}).`,
        );
        const persisted = await this.host.saveChat();
        const nextPhysicalMap = resolvePhysicalTableNames(nextCatalog);

        if (this.epochGuard.isCurrent(capturedEpoch) && !this.disposed) {
          this.physicalTableNames = nextPhysicalMap;
          this.state = {
            ...this.state,
            catalog: cloneCatalogPreservingExtras(nextCatalog),
            origin: 'udb_v3',
            lastFrameMessageIndex: commitResult.written
              ? commitResult.messageIndex
              : this.state.lastFrameMessageIndex,
          };
          this.emitTableUpdated({
            chatId,
            isolationKey,
            epoch: capturedEpoch,
            persisted,
            source: 'template_assistant',
            changedSheetKeys,
            catalog: cloneCatalogPreservingExtras(nextCatalog),
          });
        }

        return {
          ok: true,
          addedSheets,
          updatedSheets,
          preservedRowCount,
          commitResult,
          dormantSheetKeys: dormantSheetKeys.slice(),
          droppedSheetKeys: dormantSheetKeys.slice(),
          hiddenTailColumns: hiddenTailColumns.map(col => ({ ...col })),
          archivedPreviousCatalog,
        };
      },
    );
  }

  async runFillBatch(request: RunFillBatchRequest = {}): Promise<RunFillBatchResult> {
    this.assertReady();
    if (!this.aiGateway) {
      throw new TableMutationError('Cannot run fill batch: IAiGateway dependency was not provided.');
    }

    const capturedEpoch = this.epochGuard.current();
    const initialCatalog = this.state.catalog
      ? cloneCatalogPreservingExtras(this.state.catalog)
      : null;
    if (!initialCatalog) {
      throw new TableMutationError('Cannot run fill batch: no table catalog is loaded.');
    }

    const profile = this.settings?.getActiveProfile();
    const sections = profile?.sections;
    const autoFill = profile?.autoFill;
    const autoFillFloorThreshold = autoFill?.floorThreshold ?? 3;
    const defaultContextDepth =
      Number.isFinite(autoFillFloorThreshold) && autoFillFloorThreshold > 0
        ? Math.floor(autoFillFloorThreshold)
        : 3;

    const plans =
      request.groups && request.groups.length > 0
        ? request.groups
        : buildFillGroupPlans(initialCatalog, request.targetSheetKeys, {
            defaultContextDepth,
            defaultBatchSize: autoFill?.batchSize,
            presetIdBySheetName: this.resolvePresetIdBySheetNameMap(),
            fallbackPresetId:
              typeof sections?.['tableApiPreset'] === 'string'
                ? sections['tableApiPreset']
                : undefined,
          });

    const mode = request.mode ?? 'manual';
    const isAutoMode = mode === 'auto';
    const source: UdbV3MutationSource =
      request.source ??
      (mode === 'auto' ? 'auto_fill' : mode === 'group' ? 'group_fill' : 'manual_fill');
    const allTargetKeys = Array.from(new Set(plans.flatMap(plan => plan.sheetKeys)));

    const rawConcurrency = request.maxConcurrentGroups ?? Number(sections?.['maxConcurrentGroups']);
    const maxConcurrentGroups =
      Number.isFinite(rawConcurrency) && rawConcurrency > 0 ? Math.floor(rawConcurrency) : 1;

    const rawMaxRetries = request.maxRetries ?? Number(sections?.['tableMaxRetries']);
    const maxRetries =
      Number.isFinite(rawMaxRetries) && rawMaxRetries >= 1
        ? Math.floor(rawMaxRetries)
        : DEFAULT_TABLE_MAX_RETRIES;

    // AI-33: abortable pause between RETRYABLE (model-output) attempts only.
    // Request option wins, then the profile section, then master's 5000ms.
    const rawRetryDelay = request.retryDelayMs ?? Number(sections?.['tableFillRetryDelayMs']);
    const retryDelayMs =
      Number.isFinite(rawRetryDelay) && rawRetryDelay >= 0
        ? Math.floor(rawRetryDelay)
        : DEFAULT_TABLE_FILL_RETRY_DELAY_MS;
    const retrySleep = request.sleep ?? defaultTableFillRetrySleep;

    const minResponseLength = request.minResponseLength !== undefined
      ? (Number.isFinite(request.minResponseLength) && request.minResponseLength > 0
          ? Math.floor(request.minResponseLength)
          : 0)
      : resolveTableFillMinResponseLength(autoFill?.minResponseLength, sections);

    const lastPairOnly = sections ? sections['tableEditLastPairOnly'] !== false : true;
    const discardUnauthorizedTableEdits = resolveDiscardUnauthorizedTableEdits(
      sections,
      request.discardUnauthorizedTableEdits,
    );
    const nativeToolsRequested = request.nativeToolsEnabled !== undefined
      ? request.nativeToolsEnabled
      : sections?.['tableFillNativeToolsEnabled'] === true;

    // ── Wave planning (skipFloors + backlog + batchSize) ──────────────────
    const chat = this.host.getChat();
    const uptoIndex = request.messageIndex !== undefined
      ? Math.max(-1, Math.min(request.messageIndex, chat.length - 1))
      : chat.length - 1;
    const allAiIndices = getAiMessageIndices(chat, uptoIndex);
    const totalAiFloorCount = allAiIndices.length;
    const trackedMap = request.sheetLastTrackedAiFloorMap;
    const useTrackedBacklog = isAutoMode && trackedMap !== undefined;

    interface GroupWavePlan {
      readonly group: FillGroupPlan;
      readonly waves: FillBatchWaveContext[];
      readonly effectiveCount: number;
      readonly effectiveCountBySheet: Record<string, number>;
      readonly trackedBySheet: Record<string, number>;
      readonly toolsEnabled: boolean;
    }

    const fallbackAutoFill = autoFill ?? {
      enabled: true,
      updateFrequency: 1,
      floorThreshold: 3,
      tokenThreshold: 0,
      minResponseLength: 0,
      skipFloors: 0,
      batchSize: 1,
    };

    const groupPlans: GroupWavePlan[] = plans.map(group => {
      const perSheetSkip = new Map<string, number>();
      let groupSkip = 0;
      for (const sheetKey of group.sheetKeys) {
        const sheet = getSheetFromCatalog(initialCatalog, sheetKey);
        const skip = isAutoMode
          ? (request.skipFloors !== undefined
              ? Math.max(0, Math.floor(request.skipFloors))
              : sheet
                ? resolveSheetSkipFloors(sheet, fallbackAutoFill)
                : 0)
          : 0;
        perSheetSkip.set(sheetKey, skip);
        if (skip > groupSkip) groupSkip = skip;
      }
      const effectiveCount = resolveEffectiveAiFloorCount(totalAiFloorCount, groupSkip);
      const effectiveAiIndices = allAiIndices.slice(0, effectiveCount);
      const effectiveCountBySheet: Record<string, number> = {};
      const trackedBySheet: Record<string, number> = {};
      for (const sheetKey of group.sheetKeys) {
        effectiveCountBySheet[sheetKey] = resolveEffectiveAiFloorCount(
          totalAiFloorCount,
          perSheetSkip.get(sheetKey) ?? 0,
        );
        const trackedRaw = trackedMap?.[sheetKey];
        trackedBySheet[sheetKey] = trackedRaw !== undefined && Number.isFinite(trackedRaw)
          ? Math.max(0, Math.floor(trackedRaw))
          : 0;
      }

      let backlogStartOrdinal: number;
      let backlogIndices: number[];
      if (useTrackedBacklog) {
        backlogStartOrdinal = group.sheetKeys.length > 0
          ? Math.min(...group.sheetKeys.map(key => trackedBySheet[key] ?? 0))
          : 0;
        backlogIndices = effectiveAiIndices.slice(backlogStartOrdinal);
      } else {
        const windowDepth = group.contextDepth > 0 ? Math.floor(group.contextDepth) : defaultContextDepth;
        backlogIndices = effectiveAiIndices.slice(-windowDepth);
        backlogStartOrdinal = effectiveAiIndices.length - backlogIndices.length;
      }

      const waves: FillBatchWaveContext[] = [];
      if (backlogIndices.length === 0) {
        if (effectiveAiIndices.length > 0 && useTrackedBacklog) {
          // Already caught up to the skip-adjusted ceiling: no AI call.
        } else {
          const maxIdx = effectiveAiIndices.length > 0
            ? effectiveAiIndices[effectiveAiIndices.length - 1]!
            : uptoIndex;
          waves.push({
            waveIndex: 0,
            minContextMessageIndex: 0,
            maxContextMessageIndex: maxIdx,
            filledThroughAiFloorCount: effectiveCount,
          });
        }
      } else {
        const chunkSize = useTrackedBacklog
          ? (group.batchSize > 0
              ? Math.floor(group.batchSize)
              : fallbackAutoFill.batchSize > 0
                ? Math.floor(fallbackAutoFill.batchSize)
                : 1)
          : backlogIndices.length;
        for (let offset = 0; offset < backlogIndices.length; offset += chunkSize) {
          const chunk = backlogIndices.slice(offset, offset + chunkSize);
          let minIdx = chunk[0]!;
          if (minIdx > 0 && chat[minIdx - 1]?.is_user) {
            minIdx -= 1;
          }
          waves.push({
            waveIndex: waves.length,
            minContextMessageIndex: minIdx,
            maxContextMessageIndex: chunk[chunk.length - 1]!,
            filledThroughAiFloorCount: backlogStartOrdinal + offset + chunk.length,
          });
        }
      }

      const effectivePresetId = request.presetId ?? this.resolveFillPresetId(group, initialCatalog);
      let presetStreaming: boolean | undefined;
      try {
        presetStreaming = this.settings?.resolveApiPreset('table', effectivePresetId)?.stream;
      } catch {
        presetStreaming = undefined;
      }
      const streaming = request.stream ?? presetStreaming ?? false;

      return {
        group,
        waves,
        effectiveCount,
        effectiveCountBySheet,
        trackedBySheet,
        toolsEnabled: nativeToolsRequested && streaming !== true,
      };
    });

    const effectiveAiFloorCountBySheet: Record<string, number> = {};
    const filledThroughAiFloorCountBySheet: Record<string, number> = {};
    for (const planInfo of groupPlans) {
      for (const [sheetKey, count] of Object.entries(planInfo.effectiveCountBySheet)) {
        effectiveAiFloorCountBySheet[sheetKey] = count;
        filledThroughAiFloorCountBySheet[sheetKey] = planInfo.trackedBySheet[sheetKey] ?? 0;
      }
    }

    this.emitFillStart({
      chatId: this.state.chatId,
      isolationKey: this.state.isolationKey,
      mode,
      targetSheetKeys: allTargetKeys,
    });

    const endSaveWindow = this.host.beginCoalescedSaveWindow();
    const worldbookCache: WorldbookCollectCache = new Map();

    const isAbortLike = (error: unknown, signal?: AbortSignal): boolean => {
      if (signal?.aborted) return true;
      if (request.signal?.aborted) return true;
      return error instanceof Error && error.name === 'AbortError';
    };

    try {
      const outcomes = await mapWithBoundedConcurrency(
        groupPlans,
        maxConcurrentGroups,
        async (planInfo, _index, signal): Promise<{
          result: TableSqlApplyResult;
          filledThrough: number;
          aborted: boolean;
        }> => {
          const { group } = planInfo;
          this.epochGuard.assertCurrent(
            capturedEpoch,
            `Fill batch aborted before group "${group.groupKey}": session epoch ${capturedEpoch} is stale.`,
          );
          const effectiveSignal = signal ?? request.signal;
          if (isAbortLike(undefined, effectiveSignal)) {
            return {
              result: {
                ok: false,
                statementsExecuted: 0,
                totalChanges: 0,
                changedSheetKeys: [],
                lockedViolationsBlocked: 0,
                error: 'Fill aborted by user.',
              },
              filledThrough: Math.min(
                ...group.sheetKeys.map(key => planInfo.trackedBySheet[key] ?? 0),
                planInfo.effectiveCount,
              ),
              aborted: true,
            };
          }

          const aggregate: {
            ok: boolean;
            statementsExecuted: number;
            totalChanges: number;
            changedSheetKeys: Set<string>;
            lockedViolationsBlocked: number;
            revertedLockItems: RevertedLockItem[];
            commitResult?: TableSqlApplyResult['commitResult'];
            error?: string;
          } = {
            ok: true,
            statementsExecuted: 0,
            totalChanges: 0,
            changedSheetKeys: new Set<string>(),
            lockedViolationsBlocked: 0,
            revertedLockItems: [],
          };
          let aborted = false;
          let filledThrough = planInfo.waves.length > 0
            ? Math.min(...group.sheetKeys.map(key => planInfo.trackedBySheet[key] ?? 0))
            : planInfo.effectiveCount;
          if (!useTrackedBacklog) {
            filledThrough = 0;
          }

          const stageToolSql = (sql: string): { accepted: string[]; error?: string; note?: string } => {
            const allowedPhysicalNames = new Set<string>();
            for (const [sheetKey, physicalName] of this.physicalTableNames.entries()) {
              if (group.sheetKeys.includes(sheetKey)) {
                allowedPhysicalNames.add(physicalName);
              }
            }
            const statements = splitSqlStatements(normalizeSqlStructure(sql))
              .map(stmt => stmt.trim())
              .filter(stmt => stmt.length > 0);
            const kept: string[] = [];
            const rejectedTargets = new Set<string>();
            for (const stmt of statements) {
              const check = validateSqlTargetTables([stmt], allowedPhysicalNames);
              if (check.valid) {
                kept.push(stmt);
              } else {
                for (const target of check.unauthorizedTables) rejectedTargets.add(target);
              }
            }
            if (rejectedTargets.size > 0 && !discardUnauthorizedTableEdits) {
              return {
                accepted: [],
                error: `Unauthorized or forbidden SQL target(s): ${Array.from(rejectedTargets).sort().join(', ')}`,
              };
            }
            if (rejectedTargets.size > 0) {
              return {
                accepted: kept,
                note: `已丢弃 ${rejectedTargets.size} 处越权/禁止语句（${Array.from(rejectedTargets).sort().join(', ')}），其余 ${kept.length} 条已暂存。`,
              };
            }
            return { accepted: kept };
          };

          const runNativeToolRounds = async (
            initialMessages: AiChatMessage[],
            effectivePresetId: string | undefined,
          ): Promise<{ text: string } | { error: string }> => {
            const CONTINUE_GUIDE = '逐表对照原任务和表格规则核对遗漏，包括必要的纪要。无需更新的表省略，允许留空且没有填写依据的表或字段保留原样。只提交尚未接收的修改。确认没有待提交的修改时，单独调用 table_fill_done（confirmed 填 true）。';
            const MAX_TOOL_TURNS = 8;
            const history: AiChatMessage[] = initialMessages.slice();
            const acceptedStatements: string[] = [];
            const seenCallIds = new Set<string>();
            let firstContent = '';
            let lastError = '';

            for (let turn = 0; turn < MAX_TOOL_TURNS; turn += 1) {
              if (isAbortLike(undefined, effectiveSignal)) {
                throw new Error('AbortError: fill aborted by user');
              }
              this.epochGuard.assertCurrent(
                capturedEpoch,
                `Fill batch aborted during tool rounds of group "${group.groupKey}".`,
              );
              const completion: AiCompletionResult = await this.aiGateway!.complete({
                messages: history,
                namespace: 'table-fill',
                role: 'table',
                presetId: effectivePresetId,
                temperature: request.temperature,
                maxTokens: request.maxTokens,
                signal: effectiveSignal,
                tools: buildTableFillNativeTools(),
                toolChoice: 'auto',
              });
              const content = completion.content ?? '';
              if (!firstContent) firstContent = content;

              const rawCalls = completion.toolCalls ?? [];
              const turnCallKeys = new Set<string>();
              const calls: AiToolCall[] = [];
              for (const call of rawCalls) {
                const key = call.id ? JSON.stringify([call.id, call.name, call.arguments]) : null;
                if (key !== null) {
                  if (turnCallKeys.has(key)) continue;
                  turnCallKeys.add(key);
                }
                calls.push(call);
              }

              if (calls.length === 0) {
                if (turn === 0) {
                  // Model answered in prose on the first turn: legacy text fallback.
                  return { text: content };
                }
                history.push({
                  role: 'user',
                  content: `【填表工具回执】\n未收到完整的工具调用，已暂存 ${acceptedStatements.length} 条操作。\n${CONTINUE_GUIDE}`,
                });
                continue;
              }

              type ParsedCall =
                | { kind: 'sql'; sql: string }
                | { kind: 'sql-empty' }
                | { kind: 'done' }
                | { kind: 'error'; message: string };
              const parsedCalls: ParsedCall[] = [];
              for (const call of calls) {
                if (call.name === TABLE_SQL_TOOL_NAME) {
                  const parsed = parseTableFillToolArguments(call.arguments);
                  if ('error' in parsed) {
                    parsedCalls.push({ kind: 'error', message: parsed.error });
                  } else if (!parsed.sql) {
                    parsedCalls.push({ kind: 'sql-empty' });
                  } else {
                    parsedCalls.push({ kind: 'sql', sql: parsed.sql });
                  }
                } else if (call.name === TABLE_FILL_DONE_TOOL_NAME) {
                  parsedCalls.push(
                    isTableFillDoneArguments(call.arguments)
                      ? { kind: 'done' }
                      : { kind: 'error', message: 'table_fill_done 需要明确确认，参数请使用 {"confirmed":true}。' },
                  );
                } else {
                  parsedCalls.push({ kind: 'error', message: `未知工具 ${call.name}，请使用填表工具。` });
                }
              }

              const sole = parsedCalls.length === 1 ? parsedCalls[0] : undefined;
              if (sole && (sole.kind === 'done' || sole.kind === 'sql-empty')) {
                const finalSql = acceptedStatements.length > 0
                  ? `${acceptedStatements.join(';\n')};`
                  : '';
                return { text: formatTableFillToolResponse(firstContent, finalSql) };
              }

              const receipts: string[] = [];
              let allParsedOk = true;
              for (const parsed of parsedCalls) {
                let status: 'accepted' | 'rejected' | 'pending' = 'pending';
                let message = '收到本批回执后，请在下一轮单独调用 table_fill_done 确认完成。';
                if (parsed.kind === 'error') {
                  status = 'rejected';
                  message = parsed.message;
                  lastError = parsed.message;
                  allParsedOk = false;
                } else if (parsed.kind === 'sql') {
                  const staged = stageToolSql(parsed.sql);
                  if (staged.error) {
                    status = 'rejected';
                    message = staged.error;
                    lastError = staged.error;
                    allParsedOk = false;
                  } else {
                    acceptedStatements.push(...staged.accepted);
                    status = 'accepted';
                    message = staged.note ?? `本批已暂存 ${staged.accepted.length} 条操作。`;
                  }
                } else if (parsed.kind === 'done') {
                  message = '已记录确认，但 table_fill_done 必须单独调用；请下一轮单独调用它结束本轮。';
                }
                receipts.push(JSON.stringify({
                  status,
                  message,
                  total_accepted: acceptedStatements.length,
                  next: CONTINUE_GUIDE,
                }));
              }

              const ids = calls.map(call => call.id);
              const useStructured = calls.length > 0
                && ids.every(id => typeof id === 'string' && id.length > 0 && !seenCallIds.has(id))
                && new Set(ids).size === ids.length
                && allParsedOk;
              if (useStructured) {
                for (const id of ids) seenCallIds.add(id as string);
                history.push({ role: 'assistant', content, toolCalls: calls });
                calls.forEach((call, callIndex) => {
                  history.push({
                    role: 'user',
                    content: receipts[callIndex] ?? '',
                    toolCallId: call.id,
                  });
                });
              } else {
                const rawResponse = [content, ...calls.map(call => `${call.name}(${call.arguments})`)]
                  .filter(Boolean)
                  .join('\n');
                history.push({ role: 'assistant', content: rawResponse });
                history.push({ role: 'user', content: `【填表工具回执】\n${receipts.join('\n')}` });
              }
            }

            return {
              error: `模型在 8 轮内未确认填表完成，已暂存的 ${acceptedStatements.length} 条操作未保存。${lastError ? `最近一次拒绝：${lastError}` : ''}`,
            };
          };

          const abortedResult = (): TableSqlApplyResult => ({
            ok: false,
            statementsExecuted: aggregate.statementsExecuted,
            totalChanges: aggregate.totalChanges,
            changedSheetKeys: Array.from(aggregate.changedSheetKeys),
            lockedViolationsBlocked: aggregate.lockedViolationsBlocked,
            revertedLockItems: aggregate.revertedLockItems.slice(),
            ...(aggregate.commitResult ? { commitResult: aggregate.commitResult } : {}),
            error: 'Fill aborted by user.',
          });

          for (const wave of planInfo.waves) {
            if (isAbortLike(undefined, effectiveSignal)) {
              aborted = true;
              break;
            }
            let waveOk = false;
            let lastErrorFeedback = '';
            // AI-33: previous raw assistant replies + errors fed back on retry.
            const retryHistory: { response: string; error: string }[] = [];
            const recordRetryHistory = (response: string, error: string): void => {
              retryHistory.push({
                response: response.length > MAX_RETRY_HISTORY_RESPONSE_CHARS
                  ? response.slice(0, MAX_RETRY_HISTORY_RESPONSE_CHARS)
                  : response,
                error,
              });
            };
            // Abortable pause between retryable attempts; returns false when aborted.
            const waitBeforeRetry = async (attempt: number): Promise<boolean> => {
              if (attempt >= maxRetries || retryDelayMs <= 0) return !isAbortLike(undefined, effectiveSignal);
              try {
                await retrySleep(retryDelayMs, effectiveSignal);
              } catch (error: unknown) {
                if (isAbortLike(error, effectiveSignal)) return false;
                // A non-abort sleeper failure must not mask the fill error.
                this.logger.warn(`[TableDomainService] Fill retry delay failed: ${toErrorMessage(error)}`);
                return !isAbortLike(undefined, effectiveSignal);
              }
              if (isAbortLike(undefined, effectiveSignal)) return false;
              try {
                this.epochGuard.assertCurrent(
                  capturedEpoch,
                  `Fill batch aborted during retry delay of group "${group.groupKey}".`,
                );
              } catch (error: unknown) {
                if (error instanceof StaleEpochError) throw error;
                return false;
              }
              return true;
            };
            let waveLastResult: TableSqlApplyResult = {
              ok: false,
              statementsExecuted: 0,
              totalChanges: 0,
              changedSheetKeys: [],
              lockedViolationsBlocked: 0,
              error: 'Fill group did not run.',
            };

            for (let attempt = 1; attempt <= maxRetries && !aborted; attempt += 1) {
              this.epochGuard.assertCurrent(
                capturedEpoch,
                `Fill batch aborted before attempt ${attempt} of group "${group.groupKey}": session epoch ${capturedEpoch} is stale.`,
              );
              if (isAbortLike(undefined, effectiveSignal)) {
                aborted = true;
                break;
              }

              const activeCatalog = this.state.catalog
                ? cloneCatalogPreservingExtras(this.state.catalog)
                : initialCatalog;
              const baseMessages = request.buildMessages
                ? await request.buildMessages(group, activeCatalog, wave)
                : await this.buildConfiguredFillMessages(
                    group,
                    activeCatalog,
                    {
                      extraHint: request.extraHint,
                      contextDepth: request.contextDepth,
                      minContextMessageIndex: wave.minContextMessageIndex,
                      maxContextMessageIndex: wave.maxContextMessageIndex,
                      nativeToolsEnabled: planInfo.toolsEnabled,
                    },
                    worldbookCache,
                  );
              const retryFeedbackMessages: AiChatMessage[] = [];
              for (const entry of retryHistory) {
                if (entry.response) {
                  retryFeedbackMessages.push({ role: 'assistant', content: entry.response });
                }
                retryFeedbackMessages.push({
                  role: 'user',
                  content: planInfo.toolsEnabled
                    ? `上一次填表输出存在错误：${entry.error}\n请逐项修正你上一次的输出后，重新通过 table_sql 工具提交完整的 SQL 语句，或在确认无修改时调用 table_fill_done。`
                    : `上一次填表输出存在错误：${entry.error}\n请逐项修正你上一次的输出后，重新输出完整的 <tableEdit>...</tableEdit> SQL 语句。`,
                });
              }
              const messages: AiChatMessage[] = retryFeedbackMessages.length > 0 || lastErrorFeedback
                ? [...baseMessages, ...retryFeedbackMessages]
                : baseMessages.slice();
              const effectivePresetId = request.presetId ?? this.resolveFillPresetId(group, activeCatalog);

              let completionContent: string;
              try {
                if (planInfo.toolsEnabled) {
                  const toolOutcome = await runNativeToolRounds(messages, effectivePresetId);
                  if ('error' in toolOutcome) {
                    lastErrorFeedback = toolOutcome.error;
                    recordRetryHistory('', toolOutcome.error);
                    waveLastResult = {
                      ok: false,
                      statementsExecuted: 0,
                      totalChanges: 0,
                      changedSheetKeys: [],
                      lockedViolationsBlocked: 0,
                      error: toolOutcome.error,
                    };
                    if (!(await waitBeforeRetry(attempt))) {
                      aborted = true;
                      break;
                    }
                    continue;
                  }
                  completionContent = toolOutcome.text;
                } else {
                  const completion = await this.aiGateway!.complete({
                    messages,
                    namespace: 'table-fill',
                    role: 'table',
                    presetId: effectivePresetId,
                    temperature: request.temperature,
                    maxTokens: request.maxTokens,
                    signal: effectiveSignal,
                  });
                  completionContent = completion.content ?? '';
                }
              } catch (error: unknown) {
                if (error instanceof StaleEpochError) {
                  throw error;
                }
                if (isAbortLike(error, effectiveSignal)) {
                  aborted = true;
                  break;
                }
                const errMsg = toErrorMessage(error);
                lastErrorFeedback = errMsg;
                // Carry any raw assistant reply attached to a retryable
                // model error so the next attempt can repair its output.
                const rawResponse = error && typeof error === 'object'
                  && typeof (error as Record<string, unknown>)['rawResponse'] === 'string'
                  ? ((error as Record<string, unknown>)['rawResponse'] as string)
                  : '';
                waveLastResult = {
                  ok: false,
                  statementsExecuted: 0,
                  totalChanges: 0,
                  changedSheetKeys: [],
                  lockedViolationsBlocked: 0,
                  error: errMsg,
                };
                // AI-33/master: infrastructure errors (HTTP 401/403/404/5xx,
                // network failures) fail immediately — no retry hammering.
                if (classifyTableFillError(error) === 'infrastructure') {
                  break;
                }
                if (rawResponse) recordRetryHistory(rawResponse, errMsg);
                if (!(await waitBeforeRetry(attempt))) {
                  aborted = true;
                  break;
                }
                continue;
              }

              this.epochGuard.assertCurrent(
                capturedEpoch,
                `Fill batch aborted after AI completion for group "${group.groupKey}": session epoch ${capturedEpoch} is stale.`,
              );
              if (isAbortLike(undefined, effectiveSignal)) {
                aborted = true;
                break;
              }

              if (minResponseLength > 0 && completionContent.trim().length < minResponseLength) {
                const errMsg = `填表 AI 输出长度不足（${completionContent.trim().length} < ${minResponseLength}）`;
                lastErrorFeedback = errMsg;
                recordRetryHistory(completionContent, errMsg);
                waveLastResult = {
                  ok: false,
                  statementsExecuted: 0,
                  totalChanges: 0,
                  changedSheetKeys: [],
                  lockedViolationsBlocked: 0,
                  error: errMsg,
                };
                if (!(await waitBeforeRetry(attempt))) {
                  aborted = true;
                  break;
                }
                continue;
              }

              const extracted = extractTableEditBlocks(completionContent, { lastPairOnly });
              if (extracted.rawBlocks.length === 0) {
                lastErrorFeedback = MISSING_TABLE_EDIT_ERROR;
                recordRetryHistory(completionContent, MISSING_TABLE_EDIT_ERROR);
                waveLastResult = {
                  ok: false,
                  statementsExecuted: 0,
                  totalChanges: 0,
                  changedSheetKeys: [],
                  lockedViolationsBlocked: 0,
                  error: MISSING_TABLE_EDIT_ERROR,
                };
                if (!(await waitBeforeRetry(attempt))) {
                  aborted = true;
                  break;
                }
                continue;
              }

              let applyResult: TableSqlApplyResult;
              try {
                applyResult = await this.executeSqlAndDslInternal(
                  capturedEpoch,
                  extracted.sqlStatements,
                  extracted.dslCommands,
                  {
                    targetSheetKeys: group.sheetKeys,
                    messageIndex: request.messageIndex,
                    source,
                    enforceLocks: true,
                    discardUnauthorizedTableEdits,
                  },
                );
              } catch (error: unknown) {
                if (error instanceof StaleEpochError) {
                  throw error;
                }
                if (isAbortLike(error, effectiveSignal)) {
                  aborted = true;
                  break;
                }
                throw error;
              }
              waveLastResult = applyResult;
              if (applyResult.ok) {
                waveOk = true;
                break;
              }
              lastErrorFeedback = applyResult.error ?? 'SQL 执行失败';
              recordRetryHistory(completionContent, lastErrorFeedback);
              if (attempt < maxRetries && !(await waitBeforeRetry(attempt))) {
                aborted = true;
                break;
              }
            }

            if (aborted) {
              aggregate.ok = false;
              aggregate.error = 'Fill aborted by user.';
              break;
            }

            aggregate.statementsExecuted += waveLastResult.statementsExecuted;
            aggregate.totalChanges += waveLastResult.totalChanges;
            aggregate.lockedViolationsBlocked += waveLastResult.lockedViolationsBlocked;
            for (const key of waveLastResult.changedSheetKeys) aggregate.changedSheetKeys.add(key);
            if (waveLastResult.revertedLockItems) {
              aggregate.revertedLockItems.push(...waveLastResult.revertedLockItems);
            }
            if (waveLastResult.commitResult) {
              aggregate.commitResult = waveLastResult.commitResult;
            }
            if (waveOk) {
              filledThrough = wave.filledThroughAiFloorCount;
            } else {
              aggregate.ok = false;
              aggregate.error = waveLastResult.error ?? 'Fill wave failed.';
              break;
            }
          }

          if (planInfo.waves.length === 0) {
            filledThrough = planInfo.effectiveCount;
          }

          const result: TableSqlApplyResult = aborted
            ? abortedResult()
            : {
                ok: aggregate.ok,
                statementsExecuted: aggregate.statementsExecuted,
                totalChanges: aggregate.totalChanges,
                changedSheetKeys: Array.from(aggregate.changedSheetKeys),
                lockedViolationsBlocked: aggregate.lockedViolationsBlocked,
                ...(aggregate.revertedLockItems.length > 0
                  ? { revertedLockItems: aggregate.revertedLockItems.slice() }
                  : {}),
                ...(aggregate.commitResult ? { commitResult: aggregate.commitResult } : {}),
                ...(aggregate.error ? { error: aggregate.error } : {}),
              };
          return { result, filledThrough, aborted };
        },
        // Deliberately NOT forwarding `request.signal` into the mapper race:
        // abort is handled inside each group as a clean `aborted` result so
        // callers take their termination branch instead of an exception
        // (and no backup-restore on user cancel).
        undefined,
      );

      const results = outcomes.map(outcome => outcome.result);
      outcomes.forEach((outcome, index) => {
        const planInfo = groupPlans[index]!;
        for (const sheetKey of planInfo.group.sheetKeys) {
          const tracked = planInfo.trackedBySheet[sheetKey] ?? 0;
          const reached = Math.max(tracked, Math.min(outcome.filledThrough, planInfo.effectiveCountBySheet[sheetKey] ?? planInfo.effectiveCount));
          filledThroughAiFloorCountBySheet[sheetKey] = reached;
        }
      });
      const anyAborted = outcomes.some(outcome => outcome.aborted);

      return {
        ok: !anyAborted && results.every(r => r.ok),
        epoch: capturedEpoch,
        groupsProcessed: results.length,
        results,
        ...(anyAborted ? { aborted: true } : {}),
        filledThroughAiFloorCountBySheet: { ...filledThroughAiFloorCountBySheet },
        effectiveAiFloorCountBySheet: { ...effectiveAiFloorCountBySheet },
      };
    } finally {
      await endSaveWindow().catch((err: unknown): void => {
        this.logger.warn(
          `[TableDomainService] Failed to flush coalesced save window: ${toErrorMessage(err)}`,
        );
      });
      this.emitFillRunEnded();
    }
  }

  onTableUpdated(listener: (event: TableUpdateEvent) => void): () => void {
    this.tableUpdateListeners.add(listener);
    return () => {
      this.tableUpdateListeners.delete(listener);
    };
  }

  onFillStart(listener: (event: TableFillStartEvent) => void): () => void {
    this.fillStartListeners.add(listener);
    return () => {
      this.fillStartListeners.delete(listener);
    };
  }

  onFillRunEnded(listener: () => void): () => void {
    this.fillRunEndedListeners.add(listener);
    return () => {
      this.fillRunEndedListeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.epochGuard.advance();
    this.tableUpdateListeners.clear();
    this.fillStartListeners.clear();
    this.fillRunEndedListeners.clear();
    this.chatMeta = null;
    this.state = {
      ...this.state,
      ready: false,
    };
    this.sqliteEngine.close();
  }
}
