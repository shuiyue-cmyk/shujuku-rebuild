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
  deepCloneSheet,
  deepCloneTableCatalog,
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
import { buildFillGroupPlans } from './fill-planner';
import {
  buildTableFillMessages,
  parseBoundaryRulePairs,
  parseCharCardPrompt,
} from './fill-prompt-builder';
import {
  buildFlightModeBigSummarySheet,
  canEnableFlightMode,
  createDisabledFlightModeState,
  findChronicleSheetKey,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME,
  FLIGHT_MODE_META_FIELD,
  getHiddenChronicleRowIdsAfterBigSummaryInsert,
  normalizeFlightModeState,
  type FlightModeState,
  type FlightModeTransitionResult,
} from './flight-mode';
import {
  extractTableEditBlocks,
  validateSqlTargetTables,
  type ParsedDslCommand,
} from './sql-response-parser';
import {
  applySummaryIndexSequence,
  isSummaryOrChronicleSheet,
  repairCatalogIntegrity,
} from './summary-timeline';
import {
  enforceLocksOnCatalogDiff,
  getLockScopeKey,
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

export interface RunFillBatchRequest {
  readonly mode?: 'auto' | 'manual' | 'group' | 'catch_up';
  readonly targetSheetKeys?: readonly string[];
  readonly groups?: readonly FillGroupPlan[];
  readonly messageIndex?: number;
  readonly source?: UdbV3MutationSource;
  readonly signal?: AbortSignal;
  readonly buildMessages?: (group: FillGroupPlan, catalog: TableCatalog) => readonly AiChatMessage[] | Promise<readonly AiChatMessage[]>;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly presetId?: string;
  readonly maxConcurrentGroups?: number;
  readonly maxRetries?: number;
  readonly discardUnauthorizedTableEdits?: boolean;
  readonly minResponseLength?: number;
}

export interface BatchRowUpdateItem {
  readonly rowId: string;
  readonly values: readonly TableCellValue[];
}

export interface PruneFramesResult {
  readonly prunedCount: number;
  readonly promotedBoundaryIndex: number | null;
}

const MISSING_TABLE_EDIT_ERROR = 'AI响应中未找到完整有效的 <tableEdit> 标签';
const DEFAULT_TABLE_MAX_RETRIES = 3;

export interface RunFillBatchResult {
  readonly ok: boolean;
  readonly epoch: EpochToken;
  readonly groupsProcessed: number;
  readonly results: readonly TableSqlApplyResult[];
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

function resolveSpecialIndexLocksForScope(
  rawLocks: Readonly<Record<string, boolean | Readonly<Record<string, boolean>>>> | undefined,
  scopeKey: string,
): Record<string, boolean> {
  if (!rawLocks || !isPlainObject(rawLocks)) {
    return {};
  }
  const scoped = rawLocks[scopeKey];
  if (isPlainObject(scoped)) {
    const out: Record<string, boolean> = {};
    for (const [sheetKey, val] of Object.entries(scoped)) {
      if (typeof val === 'boolean') {
        out[sheetKey] = val;
      }
    }
    return out;
  }
  // Backwards-compatible flat legacy format: `{ [sheetKey]: boolean }`
  const flat: Record<string, boolean> = {};
  for (const [key, val] of Object.entries(rawLocks)) {
    if (typeof val === 'boolean') {
      flat[key] = val;
    }
  }
  return flat;
}

function parseWorldbookReadConfigFromSection(raw: unknown): WorldbookReadConfig | null {
  if (!isPlainObject(raw)) return null;
  const sourceRaw = typeof raw['source'] === 'string' ? raw['source'] : typeof raw['sourceMode'] === 'string' ? raw['sourceMode'] : 'character';
  const sourceMode: WorldbookSourceMode =
    sourceRaw === 'manual' || sourceRaw === 'chat' || sourceRaw === 'character'
      ? sourceRaw
      : 'character';

  const manualBooksRaw = raw['manualSelection'] ?? raw['manualBookNames'];
  const manualBookNames: string[] = [];
  if (Array.isArray(manualBooksRaw)) {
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
    }

    if (this.settings) {
      const activeIso = this.settings.getActiveIsolationCode();
      await this.settings.withWrite(draft => {
        const profile = draft.profiles[activeIso];
        if (!profile) return;
        const currentMap = isPlainObject(profile.sections[FLIGHT_MODE_META_FIELD])
          ? { ...(profile.sections[FLIGHT_MODE_META_FIELD] as Record<string, unknown>) }
          : {};
        currentMap[isolationKey] = deepCloneValue(nextState);
        profile.sections[FLIGHT_MODE_META_FIELD] = currentMap;
      }).catch((err: unknown): void => {
        this.logger.warn(
          `[TableDomainService] Failed syncing flight mode state to profile view: ${toErrorMessage(err)}`,
        );
      });
    }
  }

  getFlightModeState(): FlightModeState {
    const chat = this.host.getChat();
    const isolationKey = this.state.isolationKey;

    const scoped = this.metaStore.getScopedConfig(chat, isolationKey);
    if (scoped && isPlainObject(scoped[FLIGHT_MODE_META_FIELD])) {
      const rawMap = scoped[FLIGHT_MODE_META_FIELD] as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(rawMap, isolationKey)) {
        return normalizeFlightModeState(rawMap[isolationKey]);
      }
    }

    const profileSections = this.settings?.getActiveProfile().sections;
    if (profileSections && isPlainObject(profileSections[FLIGHT_MODE_META_FIELD])) {
      const rawMap = profileSections[FLIGHT_MODE_META_FIELD] as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(rawMap, isolationKey)) {
        return normalizeFlightModeState(rawMap[isolationKey]);
      }
    }

    return createDisabledFlightModeState();
  }

  getHiddenChronicleRowIds(): string[] {
    const state = this.getFlightModeState();
    return state.enabled ? state.hiddenRowIds.slice() : [];
  }

  async transitionFlightMode(
    enabled: boolean,
    options: { readonly messageIndex?: number } = {},
  ): Promise<FlightModeTransitionResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation<FlightModeTransitionResult>(
      capturedEpoch,
      async (): Promise<FlightModeTransitionResult> => {
        const currentState = this.getFlightModeState();
        const previousCatalog = this.state.catalog
          ? deepCloneTableCatalog(this.state.catalog)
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

          const templateArchive = deepCloneTableCatalog(previousCatalog);
          const chronicleExportConfigArchive = deepCloneValue(chronicleSheet.exportConfig);
          const nextCatalog = deepCloneTableCatalog(previousCatalog);
          const bigSummarySheet = buildFlightModeBigSummarySheet(chronicleSheet, nextCatalog);

          const existingByName = getSortedSheets(nextCatalog).find(
            entry => entry.sheet.name === FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME,
          );
          const bigSummarySheetKey = existingByName
            ? existingByName.sheetKey
            : FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY;
          nextCatalog[bigSummarySheetKey] = bigSummarySheet;

          const nextState: FlightModeState = {
            enabled: true,
            enabledAt: this.clock.now(),
            hiddenRowIds: currentState.hiddenRowIds.slice(),
            bigSummarySheetKey,
            archive: {
              chronicleExportConfig: chronicleExportConfigArchive,
              templateCatalog: templateArchive,
            },
          };

          this.sqliteEngine.transaction(() => {
            hydrateCatalogToSqlite(this.sqliteEngine, nextCatalog, { logger: this.logger });
          });
          await this.persistFlightModeState(nextState);
          await this.commitCatalogAndNotify(
            capturedEpoch,
            previousCatalog,
            nextCatalog,
            'system',
            options.messageIndex,
            false,
          );
          return { ok: true, state: nextState, visibleCount: check.visibleChronicleRowCount };
        }

        // Disable flight mode
        if (!currentState.enabled) {
          return { ok: false, state: currentState, reason: 'already_disabled' };
        }

        const nextCatalog = deepCloneTableCatalog(previousCatalog);
        const bigSummaryKey = currentState.bigSummarySheetKey || FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY;
        if (Object.prototype.hasOwnProperty.call(nextCatalog, bigSummaryKey)) {
          delete nextCatalog[bigSummaryKey];
        }
        // Also remove any sheet named `大总结` matching our flight-mode key
        for (const { sheetKey, sheet } of getSortedSheets(nextCatalog)) {
          if (sheet.name === FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME && sheet.uid === FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY) {
            delete nextCatalog[sheetKey];
          }
        }

        const archive = currentState.archive;
        if (archive?.chronicleExportConfig) {
          const chronicleKey = findChronicleSheetKey(nextCatalog);
          const chronicleSheet = chronicleKey ? getSheetFromCatalog(nextCatalog, chronicleKey) : null;
          if (chronicleSheet) {
            chronicleSheet.exportConfig = deepCloneValue(archive.chronicleExportConfig);
          }
        }
        if (archive?.templateCatalog) {
          for (const { sheetKey, sheet } of getSortedSheets(archive.templateCatalog)) {
            if (!getSheetFromCatalog(nextCatalog, sheetKey)) {
              nextCatalog[sheetKey] = deepCloneSheet(sheet);
            }
          }
        }

        const nextState: FlightModeState = createDisabledFlightModeState();
        this.sqliteEngine.transaction(() => {
          hydrateCatalogToSqlite(this.sqliteEngine, nextCatalog, { logger: this.logger });
        });
        await this.persistFlightModeState(nextState);
        await this.commitCatalogAndNotify(
          capturedEpoch,
          previousCatalog,
          nextCatalog,
          'system',
          options.messageIndex,
          false,
        );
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

  private async buildConfiguredFillMessages(group: FillGroupPlan, catalog: TableCatalog): Promise<AiChatMessage[]> {
    const sections = this.settings?.getActiveProfile().sections;
    const charCardPrompt = sections ? parseCharCardPrompt(sections['charCardPrompt']) : undefined;
    const extractRules = sections
      ? parseBoundaryRulePairs(sections['tableContextExtractRules'], sections['tableContextExtractTags'])
      : undefined;
    const excludeRules = sections
      ? parseBoundaryRulePairs(sections['tableContextExcludeRules'], sections['tableContextExcludeTags'])
      : undefined;

    const chat = this.host.getChat();
    let worldbookText = '';
    let nonDbWorldbookText = '';

    if (this.worldbook && sections) {
      const wbConfig = parseWorldbookReadConfigFromSection(sections['worldbookConfig']);
      if (wbConfig) {
        const recentMatchText = chat
          .slice(-Math.max(2, (group.contextDepth || 3) * 2))
          .map(msg => (typeof msg.mes === 'string' ? msg.mes : ''))
          .join('\n');
        try {
          const collected = await this.worldbook.collectWorldbookContext(wbConfig, recentMatchText);
          worldbookText = collected.formattedText;
          if (wbConfig.excludeDatabaseGenerated) {
            nonDbWorldbookText = worldbookText;
          } else {
            const nonDbCollected = await this.worldbook.collectWorldbookContext(
              { ...wbConfig, excludeDatabaseGenerated: true },
              recentMatchText,
            );
            nonDbWorldbookText = nonDbCollected.formattedText;
          }
        } catch (error: unknown) {
          this.logger.warn(
            `[TableDomainService] Failed collecting worldbook context for fill: ${toErrorMessage(error)}`,
          );
        }
      }
    }

    const lastPlotHistory = this.getLastPlotHistory?.() ?? '';
    const personaDescription = this.host.getPersonaDescription();
    const hiddenChronicleRowIds = this.getHiddenChronicleRowIds();

    return buildTableFillMessages({
      group,
      catalog,
      chat,
      physicalTableNames: this.physicalTableNames,
      contextDepth: group.contextDepth,
      tableContextExtractRules: extractRules,
      tableContextExcludeRules: excludeRules,
      charCardPrompt,
      worldbookText,
      nonDbWorldbookText,
      lastPlotHistory,
      userName: this.host.getUserName(),
      personaDescription,
      characterDescription: this.host.getCurrentCharacter()?.description,
      hiddenChronicleRowIds,
    });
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
    return this.state.catalog ? deepCloneTableCatalog(this.state.catalog) : null;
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

    const metaResult = this.persistence.loadChatMeta(chat);
    this.chatMeta = metaResult.meta ? deepCloneValue(metaResult.meta) : null;

    if (replay.found && replay.catalog !== null) {
      this.physicalTableNames = resolvePhysicalTableNames(replay.catalog);
      this.state = {
        chatId: nextChatId,
        isolationKey: nextIsolationKey,
        epoch: loadEpoch,
        ready: true,
        origin: replay.source,
        catalog: deepCloneTableCatalog(replay.catalog),
        lastFrameMessageIndex: replay.lastFrameMessageIndex,
        warnings: replay.warnings.slice(),
      };
    } else {
      this.physicalTableNames = new Map();
      this.state = {
        chatId: nextChatId,
        isolationKey: nextIsolationKey,
        epoch: loadEpoch,
        ready: true,
        origin: replay.source,
        catalog: null,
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

    const commitResult = this.persistence.commitSlot(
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
    }

    if (this.epochGuard.isCurrent(capturedEpoch) && !this.disposed) {
      this.physicalTableNames = nextPhysicalMap;
      this.state = {
        ...this.state,
        catalog: deepCloneTableCatalog(nextCatalog),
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
          catalog: deepCloneTableCatalog(nextCatalog),
        });
      }
    }

    return { commitResult, changedSheetKeys };
  }

  private applySummarySequences(
    catalog: TableCatalog,
    changedSheetKeys: ReadonlySet<string>,
    specialIndexLocks: Readonly<Record<string, boolean>>,
  ): { catalog: TableCatalog; updated: boolean } {
    let updated = false;
    const next = deepCloneTableCatalog(catalog);

    for (const sheetKey of changedSheetKeys) {
      const sheet = getSheetFromCatalog(next, sheetKey);
      if (!sheet || !isSummaryOrChronicleSheet(sheet)) continue;
      const result = applySummaryIndexSequence(sheet, {
        locked: specialIndexLocks[sheetKey] !== false,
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
    const next = deepCloneTableCatalog(catalog);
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
        ? deepCloneTableCatalog(this.state.catalog)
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
    const discardUnauthorizedTableEdits =
      options.discardUnauthorizedTableEdits !== undefined
        ? options.discardUnauthorizedTableEdits
        : sections?.['discardUnauthorizedTableEditsEnabled'] === true;

    const extracted = extractTableEditBlocks(rawResponse, { lastPairOnly });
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
        ? deepCloneTableCatalog(this.state.catalog)
        : null;
      if (!previousCatalog) {
        throw new TableMutationError(`Cannot insert row: catalog is empty (sheet "${sheetKey}").`);
      }

      const nextCatalog = deepCloneTableCatalog(previousCatalog);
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
  ): Promise<CommitFrameResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation(capturedEpoch, async () => {
      const previousCatalog = this.state.catalog
        ? deepCloneTableCatalog(this.state.catalog)
        : null;
      if (!previousCatalog) {
        throw new TableMutationError(`Cannot batch update rows: catalog is empty (sheet "${sheetKey}").`);
      }

      const nextCatalog = deepCloneTableCatalog(previousCatalog);
      const sheet = getSheetFromCatalog(nextCatalog, sheetKey);
      if (!sheet) {
        throw new TableMutationError(`Sheet not found: "${sheetKey}".`);
      }

      const headers = sheet.content[0] ?? ['row_id'];
      const rowIndexById = new Map<string, number>();
      for (let r = 1; r < sheet.content.length; r += 1) {
        const id = normalizeRowId(sheet.content[r]?.[0]);
        if (id && !rowIndexById.has(id)) {
          rowIndexById.set(id, r);
        }
      }

      let updatedCount = 0;
      for (const item of updates) {
        const targetId = String(item.rowId).trim();
        const foundIdx = rowIndexById.get(targetId);
        if (foundIdx === undefined) {
          throw new TableMutationError(`Row "${targetId}" not found in sheet "${sheetKey}".`);
        }
        const updatedRow = item.values.slice();
        if (normalizeRowId(updatedRow[0]) === null) {
          updatedRow[0] = sheet.content[foundIdx]?.[0] ?? targetId;
        }
        while (updatedRow.length < headers.length) {
          updatedRow.push(null);
        }
        sheet.content[foundIdx] = updatedRow;
        updatedCount += 1;
      }

      if (updatedCount > 0) {
        this.sqliteEngine.transaction(() => {
          hydrateCatalogToSqlite(this.sqliteEngine, nextCatalog, { logger: this.logger });
        });
      }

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

  async pruneFramesBeyondRetainLayers(retainCount: number): Promise<PruneFramesResult> {
    this.assertReady();
    const limit = Math.floor(retainCount);
    if (!Number.isFinite(limit) || limit <= 0) {
      return { prunedCount: 0, promotedBoundaryIndex: null };
    }
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation<PruneFramesResult>(
      capturedEpoch,
      async (): Promise<PruneFramesResult> => {
        const chat = this.host.getChat();
        const isolationKey = this.state.isolationKey;
        if (chat.length === 0) {
          return { prunedCount: 0, promotedBoundaryIndex: null };
        }

        const aiFloorIndices: number[] = [];
        for (let i = 0; i < chat.length; i += 1) {
          if (isAiFloor(chat[i])) {
            aiFloorIndices.push(i);
          }
        }
        if (aiFloorIndices.length <= limit) {
          return { prunedCount: 0, promotedBoundaryIndex: null };
        }

        const boundaryMessageIndex = aiFloorIndices[aiFloorIndices.length - limit]!;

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
          return { prunedCount: 0, promotedBoundaryIndex: null };
        }

        // Compute the catalog state up to (and including) boundaryMessageIndex to guarantee a valid snap root.
        const replayAtBoundary = await this.persistence.loadSlot(chat, isolationKey, boundaryMessageIndex);
        this.epochGuard.assertCurrent(
          capturedEpoch,
          `pruneFramesBeyondRetainLayers superseded (epoch ${capturedEpoch}).`,
        );

        let promotedBoundaryIndex: number | null = null;
        if (replayAtBoundary.found && replayAtBoundary.catalog !== null) {
          const boundaryEnv = getMessageEnvelope(chat[boundaryMessageIndex]);
          const existingBoundaryFrame = boundaryEnv?.[isolationKey];
          const alreadySnap =
            isPlainObject(existingBoundaryFrame) &&
            existingBoundaryFrame['v'] === UDB_V3_FORMAT_VERSION &&
            existingBoundaryFrame['kind'] === 'snap';

          if (!alreadySnap) {
            this.persistence.commitSlot(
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

        return { prunedCount, promotedBoundaryIndex };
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
        ? deepCloneTableCatalog(this.state.catalog)
        : null;
      if (!previousCatalog) {
        throw new TableMutationError(`Cannot update row: catalog is empty (sheet "${sheetKey}").`);
      }

      const nextCatalog = deepCloneTableCatalog(previousCatalog);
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

  async deleteRow(
    sheetKey: string,
    rowId: string,
    messageIndex?: number,
  ): Promise<CommitFrameResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();

    return this.enqueueSessionMutation(capturedEpoch, async () => {
      const previousCatalog = this.state.catalog
        ? deepCloneTableCatalog(this.state.catalog)
        : null;
      if (!previousCatalog) {
        throw new TableMutationError(`Cannot delete row: catalog is empty (sheet "${sheetKey}").`);
      }

      const nextCatalog = deepCloneTableCatalog(previousCatalog);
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
        ? deepCloneTableCatalog(this.state.catalog)
        : null;
      const nextCatalog = previousCatalog
        ? deepCloneTableCatalog(previousCatalog)
        : createDefaultEmptyCatalog();

      const clonedSheet = deepCloneSheet(sheet);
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
        ? deepCloneTableCatalog(this.state.catalog)
        : null;
      if (!previousCatalog || !getSheetFromCatalog(previousCatalog, sheetKey)) {
        throw new TableMutationError(`Sheet not found: "${sheetKey}".`);
      }

      const nextCatalog = deepCloneTableCatalog(previousCatalog);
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
        ? deepCloneTableCatalog(this.state.catalog)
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
          ? deepCloneTableCatalog(this.state.catalog)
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
              cloned = deepCloneTableCatalog(base);
            }
            const shell = deepCloneSheet(refSheet);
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
            catalog: nextCatalog ? deepCloneTableCatalog(nextCatalog) : null,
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
              ? deepCloneTableCatalog(nextCatalog)
              : createDefaultEmptyCatalog(),
          });
        }

        return {
          ok: true,
          removedFrames,
          modifiedFrames,
          changedSheetKeys,
          catalog: nextCatalog ? deepCloneTableCatalog(nextCatalog) : null,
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
          ? deepCloneTableCatalog(this.state.catalog)
          : null;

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
            }
          }
        }

        this.sqliteEngine.close();
        await this.sqliteEngine.open();
        this.physicalTableNames = new Map();

        const changedSheetKeys = previousCatalog
          ? getSortedSheets(previousCatalog).map(s => s.sheetKey)
          : [];
        const persisted = await this.host.saveChat();

        if (this.epochGuard.isCurrent(capturedEpoch) && !this.disposed) {
          this.state = {
            ...this.state,
            origin: 'empty',
            catalog: null,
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
            catalog: createDefaultEmptyCatalog(),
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
          ? deepCloneTableCatalog(this.state.catalog)
          : null;

        const nextCatalog: TableCatalog = {
          mate: deepCloneValue(
            templateCatalog.mate ?? previousCatalog?.mate ?? createDefaultEmptyCatalog().mate,
          ),
        };

        const claimedExistingKeys = new Set<string>();
        const existingSheets = previousCatalog ? getSortedSheets(previousCatalog) : [];
        const addedSheets: string[] = [];
        const updatedSheets: string[] = [];
        let preservedRowCount = 0;

        for (const { sheetKey, sheet: tplSheet } of getSortedSheets(templateCatalog)) {
          const clonedSheet = deepCloneSheet(tplSheet);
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
                clonedSheet.content = [targetHeaders.slice(), ...alignedRows];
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

        this.sqliteEngine.transaction(() => {
          hydrateCatalogToSqlite(this.sqliteEngine, nextCatalog, { logger: this.logger });
        });

        const chat = this.host.getChat();
        const targetIndex = this.resolveTargetMessageIndex(options.messageIndex);
        const isolationKey = this.state.isolationKey;
        const chatId = this.state.chatId;
        const changedSheetKeys = computeChangedSheetKeys(previousCatalog, nextCatalog);

        const commitResult = this.persistence.commitSlot(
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
        this.chatMeta = this.metaStore.readChatMeta(chat);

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
            catalog: deepCloneTableCatalog(nextCatalog),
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
            catalog: deepCloneTableCatalog(nextCatalog),
          });
        }

        return {
          ok: true,
          addedSheets,
          updatedSheets,
          preservedRowCount,
          commitResult,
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
      ? deepCloneTableCatalog(this.state.catalog)
      : null;
    if (!initialCatalog) {
      throw new TableMutationError('Cannot run fill batch: no table catalog is loaded.');
    }

    const sections = this.settings?.getActiveProfile().sections;
    const autoFillFloorThreshold = this.settings?.getActiveProfile().autoFill.floorThreshold ?? 3;
    const defaultContextDepth =
      Number.isFinite(autoFillFloorThreshold) && autoFillFloorThreshold > 0
        ? Math.floor(autoFillFloorThreshold)
        : 3;

    const plans =
      request.groups && request.groups.length > 0
        ? request.groups
        : buildFillGroupPlans(initialCatalog, request.targetSheetKeys, {
            defaultContextDepth,
            presetIdBySheetName: this.resolvePresetIdBySheetNameMap(),
            fallbackPresetId:
              typeof sections?.['tableApiPreset'] === 'string'
                ? sections['tableApiPreset']
                : undefined,
          });

    const mode = request.mode ?? 'manual';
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

    const rawMinRespLen =
      request.minResponseLength ??
      Number(sections?.['tableFillMinResponseLength'] ?? this.settings?.getActiveProfile().autoFill.minResponseLength ?? 0);
    const minResponseLength =
      Number.isFinite(rawMinRespLen) && rawMinRespLen > 0 ? Math.floor(rawMinRespLen) : 0;

    const lastPairOnly = sections ? sections['tableEditLastPairOnly'] !== false : true;
    const discardUnauthorizedTableEdits =
      request.discardUnauthorizedTableEdits !== undefined
        ? request.discardUnauthorizedTableEdits
        : sections?.['discardUnauthorizedTableEditsEnabled'] === true;

    this.emitFillStart({
      chatId: this.state.chatId,
      isolationKey: this.state.isolationKey,
      mode,
      targetSheetKeys: allTargetKeys,
    });

    const endSaveWindow = this.host.beginCoalescedSaveWindow();

    try {
      const results = await mapWithBoundedConcurrency(
        plans,
        maxConcurrentGroups,
        async (group, _index, signal): Promise<TableSqlApplyResult> => {
          this.epochGuard.assertCurrent(
            capturedEpoch,
            `Fill batch aborted before group "${group.groupKey}": session epoch ${capturedEpoch} is stale.`,
          );

          let lastResult: TableSqlApplyResult = {
            ok: false,
            statementsExecuted: 0,
            totalChanges: 0,
            changedSheetKeys: [],
            lockedViolationsBlocked: 0,
            error: 'Fill group did not run.',
          };
          let lastErrorFeedback = '';

          for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
            this.epochGuard.assertCurrent(
              capturedEpoch,
              `Fill batch aborted before attempt ${attempt} of group "${group.groupKey}": session epoch ${capturedEpoch} is stale.`,
            );

            const activeCatalog = this.state.catalog
              ? deepCloneTableCatalog(this.state.catalog)
              : initialCatalog;
            const baseMessages = request.buildMessages
              ? await request.buildMessages(group, activeCatalog)
              : await this.buildConfiguredFillMessages(group, activeCatalog);
            const messages: AiChatMessage[] = lastErrorFeedback
              ? [
                  ...baseMessages,
                  {
                    role: 'user',
                    content: `上一次填表输出存在错误：${lastErrorFeedback}\n请严格修正后重新输出完整的 <tableEdit>...</tableEdit> SQL 语句。`,
                  },
                ]
              : baseMessages.slice();
            const effectivePresetId = request.presetId ?? this.resolveFillPresetId(group, activeCatalog);

            let completionContent: string;
            try {
              const completion = await this.aiGateway!.complete({
                messages,
                namespace: 'table-fill',
                role: 'table',
                presetId: effectivePresetId,
                temperature: request.temperature,
                maxTokens: request.maxTokens,
                signal: signal ?? request.signal,
              });
              completionContent = completion.content ?? '';
            } catch (error: unknown) {
              if (error instanceof StaleEpochError) {
                throw error;
              }
              const errMsg = toErrorMessage(error);
              lastErrorFeedback = errMsg;
              lastResult = {
                ok: false,
                statementsExecuted: 0,
                totalChanges: 0,
                changedSheetKeys: [],
                lockedViolationsBlocked: 0,
                error: errMsg,
              };
              continue;
            }

            this.epochGuard.assertCurrent(
              capturedEpoch,
              `Fill batch aborted after AI completion for group "${group.groupKey}": session epoch ${capturedEpoch} is stale.`,
            );

            if (minResponseLength > 0 && completionContent.trim().length < minResponseLength) {
              const errMsg = `填表 AI 输出长度不足（${completionContent.trim().length} < ${minResponseLength}）`;
              lastErrorFeedback = errMsg;
              lastResult = {
                ok: false,
                statementsExecuted: 0,
                totalChanges: 0,
                changedSheetKeys: [],
                lockedViolationsBlocked: 0,
                error: errMsg,
              };
              continue;
            }

            const extracted = extractTableEditBlocks(completionContent, { lastPairOnly });
            if (extracted.rawBlocks.length === 0) {
              lastErrorFeedback = MISSING_TABLE_EDIT_ERROR;
              lastResult = {
                ok: false,
                statementsExecuted: 0,
                totalChanges: 0,
                changedSheetKeys: [],
                lockedViolationsBlocked: 0,
                error: MISSING_TABLE_EDIT_ERROR,
              };
              continue;
            }

            const applyResult = await this.executeSqlAndDslInternal(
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
            lastResult = applyResult;
            if (applyResult.ok) {
              return applyResult;
            }
            lastErrorFeedback = applyResult.error ?? 'SQL 执行失败';
          }

          return lastResult;
        },
        request.signal,
      );

      return {
        ok: results.every(r => r.ok),
        epoch: capturedEpoch,
        groupsProcessed: results.length,
        results,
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
