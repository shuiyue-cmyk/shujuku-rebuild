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
  TableFillStartEvent,
  TableLockBucket,
  TableSessionState,
  TableSqlApplyResult,
  TableUpdateEvent,
} from '../contracts';
import { buildFillGroupPlans } from './fill-planner';
import {
  buildTableFillMessages,
  parseBoundaryRulePairs,
  parseCharCardPrompt,
} from './fill-prompt-builder';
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
  readonly buildMessages?: (group: FillGroupPlan, catalog: TableCatalog) => readonly AiChatMessage[];
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly presetId?: string;
}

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

export class TableDomainService implements ITableDomain {
  private readonly host: IHostGateway;
  private readonly persistence: UnifiedChatPersistence;
  private readonly sqliteEngine: ISqliteEngine;
  private readonly settings: ISettingsDomain | undefined;
  private readonly aiGateway: IAiGateway | undefined;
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
    return {
      locksBySheetKey,
      specialIndexLocks: profile.specialIndexLocks,
    };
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

  private buildConfiguredFillMessages(group: FillGroupPlan, catalog: TableCatalog): AiChatMessage[] {
    const sections = this.settings?.getActiveProfile().sections;
    const charCardPrompt = sections ? parseCharCardPrompt(sections['charCardPrompt']) : undefined;
    const extractRules = sections ? parseBoundaryRulePairs(sections['tableContextExtractRules']) : undefined;
    const excludeRules = sections ? parseBoundaryRulePairs(sections['tableContextExcludeRules']) : undefined;
    const lastPairOnly = sections ? sections['tableEditLastPairOnly'] === true : false;

    return buildTableFillMessages({
      group,
      catalog,
      chat: this.host.getChat(),
      physicalTableNames: this.physicalTableNames,
      contextDepth: group.contextDepth,
      tableEditLastPairOnly: lastPairOnly,
      tableContextExtractRules: extractRules,
      tableContextExcludeRules: excludeRules,
      charCardPrompt,
      userName: this.host.getUserName(),
      characterDescription: this.host.getCurrentCharacter()?.description,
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

      if (statements.length > 0) {
        const validation = validateSqlTargetTables(statements, allowedPhysicalNames);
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

      if (statements.length === 0 && dslCommands.length === 0) {
        return {
          ok: true,
          statementsExecuted: 0,
          totalChanges: 0,
          changedSheetKeys: [],
          lockedViolationsBlocked: 0,
        };
      }

      const { locksBySheetKey, specialIndexLocks } = this.getCurrentLockConfig();

      let statementsExecuted = 0;
      let totalChanges = 0;
      let lockedViolationsBlocked = 0;
      let finalCatalog: TableCatalog;

      try {
        finalCatalog = this.sqliteEngine.transaction(() => {
          let needsRehydrate = false;

          if (statements.length > 0) {
            const batchResult = this.sqliteEngine.runBatch(statements);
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
    } = {},
  ): Promise<TableSqlApplyResult> {
    this.assertReady();
    const capturedEpoch = this.epochGuard.current();
    const extracted = extractTableEditBlocks(rawResponse);

    return this.executeSqlAndDslInternal(
      capturedEpoch,
      extracted.sqlStatements,
      extracted.dslCommands,
      {
        targetSheetKeys: options.targetSheetKeys,
        messageIndex: options.messageIndex,
        source: options.source ?? 'auto_fill',
        enforceLocks: true,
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

    const plans =
      request.groups && request.groups.length > 0
        ? request.groups
        : buildFillGroupPlans(initialCatalog, request.targetSheetKeys);

    const mode = request.mode ?? 'manual';
    const source: UdbV3MutationSource =
      request.source ??
      (mode === 'auto' ? 'auto_fill' : mode === 'group' ? 'group_fill' : 'manual_fill');
    const allTargetKeys = Array.from(new Set(plans.flatMap(plan => plan.sheetKeys)));

    this.emitFillStart({
      chatId: this.state.chatId,
      isolationKey: this.state.isolationKey,
      mode,
      targetSheetKeys: allTargetKeys,
    });

    const endSaveWindow = this.host.beginCoalescedSaveWindow();
    const results: TableSqlApplyResult[] = [];
    let groupsProcessed = 0;

    try {
      for (const group of plans) {
        this.epochGuard.assertCurrent(
          capturedEpoch,
          `Fill batch aborted before group "${group.groupKey}": session epoch ${capturedEpoch} is stale.`,
        );

        const activeCatalog = this.state.catalog
          ? deepCloneTableCatalog(this.state.catalog)
          : initialCatalog;
        const messages = request.buildMessages
          ? request.buildMessages(group, activeCatalog)
          : this.buildConfiguredFillMessages(group, activeCatalog);
        const effectivePresetId = request.presetId ?? this.resolveFillPresetId(group, activeCatalog);

        const completion = await this.aiGateway.complete({
          messages,
          namespace: 'table-fill',
          role: 'table',
          presetId: effectivePresetId,
          temperature: request.temperature,
          maxTokens: request.maxTokens,
          signal: request.signal,
        });

        this.epochGuard.assertCurrent(
          capturedEpoch,
          `Fill batch aborted after AI completion for group "${group.groupKey}": session epoch ${capturedEpoch} is stale.`,
        );

        const extracted = extractTableEditBlocks(completion.content);
        const applyResult = await this.executeSqlAndDslInternal(
          capturedEpoch,
          extracted.sqlStatements,
          extracted.dslCommands,
          {
            targetSheetKeys: group.sheetKeys,
            messageIndex: request.messageIndex,
            source,
            enforceLocks: true,
          },
        );
        results.push(applyResult);
        groupsProcessed += 1;
      }

      return {
        ok: results.every(r => r.ok),
        epoch: capturedEpoch,
        groupsProcessed,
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
