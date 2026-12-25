/**
 * domain/table/table-domain.ts — Core `TableDomainService` implementing `ITableDomain`.
 *
 * Manages per-session SQLite hydration, read-only SQL gating, epoch-guarded
 * serialized mutations, identity lock enforcement, summary index sequencing,
 * AI fill orchestration, and canonical `udb_v3` persistence.
 *
 * Zero global mutable singletons, zero side-effect imports, zero legacy imports.
 */

import {
  EpochGuard,
  KeyedAsyncQueue,
  StaleEpochError,
} from '../../core/concurrency';
import {
  NOOP_LOGGER,
  SYSTEM_CLOCK,
  type Clock,
  type EpochToken,
  type IHostGateway,
  type ISqliteEngine,
  type Logger,
  type QueryResult,
  type SqlCellValue,
} from '../../core/contracts';
import { resolvePhysicalTableNames } from '../../core/sheet-identity';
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
import { canonicalEqual, computeCatalogDelta } from '../../infra/persistence/codec';
import type { CommitFrameResult, UdbV3MutationSource } from '../../infra/persistence/types';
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

function buildDefaultFillMessages(
  group: FillGroupPlan,
  catalog: TableCatalog,
): AiChatMessage[] {
  const sheetSummaries: string[] = [];
  for (const sheetKey of group.sheetKeys) {
    const sheet = getSheetFromCatalog(catalog, sheetKey);
    if (!sheet) continue;
    const headers = sheet.content[0] ?? [];
    sheetSummaries.push(`- ${sheet.name} (${sheetKey}): columns [${headers.map(h => String(h ?? '')).join(', ')}]`);
  }
  return [
    {
      role: 'system',
      content: 'Output SQL mutations wrapped inside <tableEdit>...</tableEdit>. Only modify listed tables.',
    },
    {
      role: 'user',
      content: `Update target sheets:\n${sheetSummaries.join('\n')}`,
    },
  ];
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
  private readonly logger: Logger;

  private readonly epochGuard = new EpochGuard(0);
  private readonly mutationQueue = new KeyedAsyncQueue();
  private readonly tableUpdateListeners = new Set<(event: TableUpdateEvent) => void>();
  private readonly fillStartListeners = new Set<(event: TableFillStartEvent) => void>();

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

  private physicalTableNames: Map<string, string> = new Map();
  private disposed = false;

  constructor(options: TableDomainServiceOptions) {
    this.host = options.host;
    this.persistence = options.persistence;
    this.sqliteEngine = options.sqliteEngine;
    this.settings = options.settings;
    this.aiGateway = options.aiGateway;
    // Clock reserved for future telemetry hooks without altering persistence timestamps.
    void (options.clock ?? SYSTEM_CLOCK);
    this.logger = options.logger ?? NOOP_LOGGER;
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
        locked: Boolean(specialIndexLocks[sheetKey]),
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
          : buildDefaultFillMessages(group, activeCatalog);

        const completion = await this.aiGateway.complete({
          messages,
          namespace: 'table-fill',
          role: 'table',
          presetId: request.presetId,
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

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.epochGuard.advance();
    this.tableUpdateListeners.clear();
    this.fillStartListeners.clear();
    this.state = {
      ...this.state,
      ready: false,
    };
    this.sqliteEngine.close();
  }
}
