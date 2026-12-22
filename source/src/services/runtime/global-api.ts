/**
 * Global compatibility facade: `window.AutoCardUpdaterAPI` and
 * `globalThis.unbirthDBPrepareCompletion` (manifest `generate_interceptor`).
 *
 * Methods delegate to the headless runtime; the install handle restores every
 * previously existing global on dispose so tests and hot reloads stay clean.
 */

import {
  GENERATE_INTERCEPTOR_NAME,
  GLOBAL_API_NAME,
  readBuildVersion,
} from '../../core/constants';
import { getHostWindow } from '../../core/host/bridge';
import { isAiFloor } from '../../core/utils/text';
import type { AutoLoopState, FlightModeState } from '../../core/types/plot';
import type { UnbirthSettings } from '../../core/types/settings';
import { getTableSheets, type TableDatabase } from '../../core/types/table';
import { deepClone, isPlainObject } from '../../core/utils/json';
import { logWarn } from '../../core/utils/logger';
import type { ChatGateway } from '../../data/gateways/chat-gateway';
import {
  createGenerateInterceptor,
  type GenerateInterceptor,
  type GenerateInterceptorDeps,
} from '../plot/interceptor';
import {
  deleteRow as crudDeleteRow,
  insertRow as crudInsertRow,
  updateRow as crudUpdateRow,
  type InsertRowOptions,
  type RowInput,
} from '../table/table-crud';
import type { SendLeaseManager } from './send-lease';
import type {
  ImportSettingsResult,
  SaveSettingsResult,
  SettingsService,
  SettingsWriteResult,
} from './settings-service';
import type { RuntimeStateStore, RuntimeUpdateProgress } from './state-store';

export interface RuntimeUiSurface {
  openVisualizer(): Promise<boolean>;
  openSettings(): Promise<boolean>;
  togglePanel?(): Promise<boolean> | boolean;
}

export type PublicTableHistoryResult =
  | { success: true; snapshots: Array<{ messageIndex: number; data: TableDatabase }> }
  | {
    success: false;
    code: 'invalid_message_indices' | 'host_unavailable' | 'context_changed' | 'replay_failed';
    error: string;
  };

export interface RunSqlOptions {
  mode?: 'query' | 'mutation';
  strictDml?: boolean;
  skipChatSave?: boolean;
  skipNotify?: boolean;
  [key: string]: unknown;
}

export interface SqlQueryPayload {
  success: true;
  type: 'query';
  columns: string[];
  values: unknown[][];
  rows: Record<string, unknown>[];
  sql: string;
}

export interface SqlMutationPayload {
  success: true;
  type: 'mutation';
  database: TableDatabase;
  affectedSheetKeys: string[];
  statements: string[];
  sql: string;
}

export type SqlApiResult =
  | SqlQueryPayload
  | SqlMutationPayload
  | { success: false; error: string };

export interface GlobalApiStatus {
  initialized: boolean;
  chatId: string;
  isolationKey: string;
  hasDatabase: boolean;
  isUpdating: boolean;
  updateProgress: RuntimeUpdateProgress;
  autoLoopState: AutoLoopState;
  flightMode: FlightModeState | null;
  lastError: string | null;
  chatChangeEpoch: number;
  stopEpoch: number;
  version: string;
}

export interface GlobalApiRuntime {
  store: RuntimeStateStore;
  settings: SettingsService;
  sendLease: SendLeaseManager;
  getChatGateway(): ChatGateway;
  getSettings(): UnbirthSettings;
  getCurrentDb(): TableDatabase | null;
  setCurrentDb(db: TableDatabase | null): void;
  getChatScope(): { chatId: string; isolationKey: string };
  updateSettings(patch: Record<string, unknown>, options?: { source?: string }): SettingsWriteResult;
  transactSettings(fields: readonly string[], mutate: (settings: UnbirthSettings) => void): SettingsWriteResult;
  saveSettings(): SaveSettingsResult;
  reloadSettings(): void;
  refreshDatabase(): Promise<TableDatabase | null>;
  exportTableSnapshotsAtMessages(messageIndices: unknown): Promise<PublicTableHistoryResult>;
  syncWorldbookNow(): Promise<unknown>;
  runManualUpdate(): Promise<boolean>;
  runSql(sql: string, params?: unknown[], options?: RunSqlOptions): Promise<SqlApiResult>;
  getLastSqlError(): unknown;
  stopAll(): void;
  cancelOptimization(): void;
  getInterceptorDeps(): GenerateInterceptorDeps;
  getUiSurface(): RuntimeUiSurface | null;
  callAi?(messages: unknown[], options?: Record<string, unknown>): Promise<string | null>;
  getTemplatePresetNames?(): string[];
  getTableTemplate?(options?: Record<string, unknown>): TableDatabase | null;
  switchTemplatePreset?(presetName: unknown, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
  exportTemplate?(options?: Record<string, unknown>): Promise<boolean>;
  importTemplate?(input: unknown, options?: Record<string, unknown>): Promise<boolean>;
  deleteInjectedEntries?(): Promise<boolean>;
  resetAllDefaults?(): Promise<boolean>;
  exportCombinedSettings?(): Promise<boolean>;
  importCombinedSettings?(payload?: unknown): Promise<boolean>;
  exportJsonData?(): Promise<boolean>;
}

export interface AutoCardUpdaterApi {
  getSettings(): UnbirthSettings;
  updateSettings(patch: Record<string, unknown>, options?: { source?: string }): SettingsWriteResult;
  saveSettings(): SaveSettingsResult;
  reloadSettings(): void;
  exportSettings(): string;
  importSettings(json: string): ImportSettingsResult;
  getCurrentTableData(): TableDatabase | Record<string, never>;
  exportTableAsJson(): TableDatabase | Record<string, never>;
  importTableAsJson(jsonString: unknown, options?: Record<string, unknown>): Promise<boolean>;
  restoreTableAsJson(jsonString: unknown): Promise<boolean>;
  triggerUpdate(): Promise<boolean>;
  exportTableSnapshotsAtMessages(messageIndices: unknown): Promise<PublicTableHistoryResult>;
  updateCell(...args: unknown[]): boolean;
  updateRow(...args: unknown[]): boolean;
  insertRow(...args: unknown[]): boolean;
  deleteRow(...args: unknown[]): boolean;
  getTableSummaries(): Array<{ sheetKey: string; name: string; rowCount: number }>;
  manualUpdate(): Promise<boolean>;
  refreshWorldbook(): Promise<unknown>;
  syncWorldbookEntries(): Promise<unknown>;
  refreshDataAndWorldbook(): Promise<unknown>;
  runSql(sql: string, params?: unknown[], options?: RunSqlOptions): Promise<SqlApiResult>;
  executeSql(sql: unknown, params?: unknown[], options?: RunSqlOptions): Promise<SqlApiResult>;
  executeSqlQuery(sql: string, params?: unknown[]): Promise<SqlApiResult>;
  executeSqlMutation(sql: string, params?: unknown[], options?: RunSqlOptions): Promise<SqlApiResult>;
  executeSqlBatch(statements: unknown, options?: RunSqlOptions): Promise<SqlApiResult>;
  getLastSqlApiError(): unknown;
  getStatus(): GlobalApiStatus;
  getVersion(): string;
  openVisualizer(): Promise<boolean>;
  openSettings(): Promise<boolean>;
  togglePanel(): Promise<boolean>;
  stopAll(): void;
  cancelContentOptimization(): void;
  registerTableUpdateCallback(callback: unknown): void;
  unregisterTableUpdateCallback(callback: unknown): void;
  _notifyTableUpdate(meta?: { persisted?: boolean }): void;
  registerTableFillStartCallback(callback: unknown): void;
  unregisterTableFillStartCallback(callback: unknown): void;
  _notifyTableFillStart(): void;
  getUpdateConfigParams(): Record<string, number>;
  setUpdateConfigParams(params: Record<string, unknown>): boolean;
  getManualSelectedTables(): { selectedTables: string[]; hasManualSelection: boolean };
  setManualSelectedTables(sheetKeys: unknown): boolean;
  clearManualSelectedTables(): boolean;
  callAI(messages: unknown[], options?: Record<string, unknown>): Promise<string | null>;
  getTableTemplate(options?: Record<string, unknown>): TableDatabase | Record<string, never> | null;
  switchTemplatePreset(presetName: unknown, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
  getTemplatePresetNames(): string[];
  switchPlotPreset(presetName: unknown): boolean;
  getPlotPresets(): unknown[];
  getPlotPresetNames(): string[];
  getApiPresets(): unknown[];
  saveApiPreset(presetData: unknown): boolean;
  deleteApiPreset(presetName: unknown): boolean;
  loadApiPreset(presetName: unknown): boolean;
  queryTableRows(options?: Record<string, unknown>): Promise<SqlApiResult | null>;
  getStoryContext(maxTurns?: number): string;
  resetAllDefaults(): Promise<boolean>;
  exportCombinedSettings(): Promise<boolean>;
  importCombinedSettings(payload?: unknown): Promise<boolean>;
  deleteInjectedEntries(): Promise<boolean>;
  exportJsonData(): Promise<boolean>;
  exportTemplate(options?: Record<string, unknown>): Promise<boolean>;
  importTemplate(input?: unknown, options?: Record<string, unknown>): Promise<boolean>;
  [key: string]: unknown;
}

export interface GlobalApiHandle {
  api: AutoCardUpdaterApi;
  interceptor: GenerateInterceptor;
  dispose(): void;
}

type AnyCallback = (...args: unknown[]) => unknown;

interface CallbackNotifier {
  registerTableUpdateCallback(callback: unknown): void;
  unregisterTableUpdateCallback(callback: unknown): void;
  notifyTableUpdate(meta: { persisted: boolean }): void;
  registerTableFillStartCallback(callback: unknown): void;
  unregisterTableFillStartCallback(callback: unknown): void;
  notifyTableFillStart(): void;
  dispose(): void;
}

function createCallbackNotifier(runtime: GlobalApiRuntime): CallbackNotifier {
  const tableUpdateCallbacks: AnyCallback[] = [];
  const tableFillStartCallbacks: AnyCallback[] = [];
  let notifying = false;
  let pendingFollowUp = false;
  let pendingPersisted = true;

  const notifyOnce = (meta: { persisted: boolean }): void => {
    if (tableUpdateCallbacks.length === 0) return;
    const snapshot = runtime.getCurrentDb();
    const data = snapshot ? deepClone(snapshot) : {};
    for (const callback of [...tableUpdateCallbacks]) {
      try {
        callback(data, meta);
      } catch (error) {
        logWarn('[RuntimeAPI] 表格更新回调执行失败:', error);
      }
    }
  };

  const notifyTableUpdate = (meta: { persisted: boolean }): void => {
    if (notifying) {
      pendingFollowUp = true;
      if (!meta.persisted) pendingPersisted = false;
      return;
    }
    notifying = true;
    try {
      pendingFollowUp = false;
      pendingPersisted = true;
      notifyOnce(meta);
      if (pendingFollowUp) {
        pendingFollowUp = false;
        const followUp = { persisted: pendingPersisted };
        pendingPersisted = true;
        notifyOnce(followUp);
      }
    } finally {
      notifying = false;
    }
  };

  return {
    registerTableUpdateCallback(callback: unknown): void {
      if (typeof callback === 'function' && !tableUpdateCallbacks.includes(callback as AnyCallback)) {
        tableUpdateCallbacks.push(callback as AnyCallback);
      }
    },
    unregisterTableUpdateCallback(callback: unknown): void {
      const index = tableUpdateCallbacks.indexOf(callback as AnyCallback);
      if (index >= 0) tableUpdateCallbacks.splice(index, 1);
    },
    notifyTableUpdate,
    registerTableFillStartCallback(callback: unknown): void {
      if (typeof callback === 'function' && !tableFillStartCallbacks.includes(callback as AnyCallback)) {
        tableFillStartCallbacks.push(callback as AnyCallback);
      }
    },
    unregisterTableFillStartCallback(callback: unknown): void {
      const index = tableFillStartCallbacks.indexOf(callback as AnyCallback);
      if (index >= 0) tableFillStartCallbacks.splice(index, 1);
    },
    notifyTableFillStart(): void {
      for (const callback of [...tableFillStartCallbacks]) {
        try {
          callback();
        } catch (error) {
          logWarn('[RuntimeAPI] 填表开始回调执行失败:', error);
        }
      }
    },
    dispose(): void {
      tableUpdateCallbacks.length = 0;
      tableFillStartCallbacks.length = 0;
    },
  };
}

interface ResolvedSheet {
  sheetKey: string;
  sheet: TableDatabase[string];
}

function findSheet(database: TableDatabase | null, tableNameOrKey: unknown): ResolvedSheet | null {
  if (!database || !isPlainObject(database)) return null;
  const needle = String(tableNameOrKey ?? '').trim();
  if (!needle) return null;
  const record = database as Record<string, unknown>;
  if (needle.startsWith('sheet_') && isPlainObject(record[needle])) {
    return { sheetKey: needle, sheet: record[needle] as TableDatabase[string] };
  }
  for (const [sheetKey, value] of Object.entries(record)) {
    if (!sheetKey.startsWith('sheet_') || !isPlainObject(value)) continue;
    if (String((value as { name?: unknown }).name ?? '').trim() === needle) {
      return { sheetKey, sheet: value as TableDatabase[string] };
    }
  }
  return null;
}

function resolveRowId(content: unknown[][], rowIdOrIndex: unknown): string | null {
  if (Array.isArray(content) === false) return null;
  if (typeof rowIdOrIndex === 'number' && Number.isInteger(rowIdOrIndex) && rowIdOrIndex >= 1) {
    const row = content[rowIdOrIndex];
    if (!Array.isArray(row)) return null;
    const id = String(row[0] ?? '').trim();
    return id || null;
  }
  const direct = String(rowIdOrIndex ?? '').trim();
  if (!direct) return null;
  for (let index = 1; index < content.length; index += 1) {
    const row = content[index];
    if (Array.isArray(row) && String(row[0] ?? '').trim() === direct) return direct;
  }
  return null;
}

function applyDatabaseChange(runtime: GlobalApiRuntime, next: TableDatabase): void {
  runtime.setCurrentDb(next);
}

function buildTableCrudApi(runtime: GlobalApiRuntime): Pick<
  AutoCardUpdaterApi,
  'updateCell' | 'updateRow' | 'insertRow' | 'deleteRow' | 'getTableSummaries'
> {
  const updateCell = (...args: unknown[]): boolean => {
    const database = runtime.getCurrentDb();
    if (!database) return false;
    let tableName: unknown;
    let rowIndex: unknown;
    let colIdentifier: unknown;
    let value: unknown;
    if (args.length === 1 && isPlainObject(args[0])) {
      const options = args[0];
      tableName = options.tableName ?? options.table;
      rowIndex = options.rowIndex ?? options.row;
      colIdentifier = options.colIdentifier ?? options.column ?? options.col;
      value = options.value;
    } else {
      [tableName, rowIndex, colIdentifier, value] = args;
    }
    const target = findSheet(database, tableName);
    if (!target) return false;
    const sheet = target.sheet as { content?: unknown[][]; name?: string };
    const content = Array.isArray(sheet.content) ? sheet.content : null;
    if (!content || content.length < 2) return false;

    const rowNumber = Number(rowIndex);
    if (!Number.isInteger(rowNumber) || rowNumber < 1 || rowNumber >= content.length) return false;
    const header = content[0] as unknown[];
    let colIndex = -1;
    if (typeof colIdentifier === 'number' && Number.isInteger(colIdentifier)) {
      colIndex = colIdentifier >= 0 && colIdentifier < header.length ? colIdentifier : -1;
    } else {
      const colText = String(colIdentifier ?? '').trim();
      if (!colText) return false;
      if (/^\d+$/.test(colText)) {
        const numeric = Number(colText);
        colIndex = numeric >= 0 && numeric < header.length ? numeric : -1;
      } else {
        colIndex = header.findIndex((name) => String(name ?? '').trim() === colText);
      }
    }
    if (colIndex <= 0) return false;

    const next = deepClone(database);
    const nextSheet = findSheet(next, target.sheetKey)?.sheet as { content?: unknown[][] } | undefined;
    const nextContent = nextSheet?.content;
    if (!nextContent || !Array.isArray(nextContent[rowNumber])) return false;
    const row = nextContent[rowNumber] as unknown[];
    while (row.length <= colIndex) row.push(null);
    row[colIndex] = value === undefined || value === null ? null : String(value);
    applyDatabaseChange(runtime, next);
    return true;
  };

  const updateRow = (...args: unknown[]): boolean => {
    const database = runtime.getCurrentDb();
    if (!database) return false;
    const [tableName, rowIdOrIndex, data] = args;
    const target = findSheet(database, tableName);
    if (!target || !data || typeof data !== 'object') return false;
    const content = (target.sheet as { content?: unknown[][] }).content ?? [];
    const rowId = resolveRowId(content, rowIdOrIndex);
    if (!rowId) return false;
    try {
      const next = crudUpdateRow(database, target.sheetKey, rowId, data as RowInput);
      applyDatabaseChange(runtime, next);
      return true;
    } catch (error) {
      logWarn('[RuntimeAPI] updateRow 失败:', error);
      return false;
    }
  };

  const insertRow = (...args: unknown[]): boolean => {
    const database = runtime.getCurrentDb();
    if (!database) return false;
    const [tableName, data, options] = args;
    const target = findSheet(database, tableName);
    if (!target || !data || typeof data !== 'object') return false;
    try {
      const next = crudInsertRow(database, target.sheetKey, data as RowInput, (options ?? {}) as InsertRowOptions);
      applyDatabaseChange(runtime, next);
      return true;
    } catch (error) {
      logWarn('[RuntimeAPI] insertRow 失败:', error);
      return false;
    }
  };

  const deleteRow = (...args: unknown[]): boolean => {
    const database = runtime.getCurrentDb();
    if (!database) return false;
    const [tableName, rowIdOrIndex] = args;
    const target = findSheet(database, tableName);
    if (!target) return false;
    const content = (target.sheet as { content?: unknown[][] }).content ?? [];
    const rowId = resolveRowId(content, rowIdOrIndex);
    if (!rowId) return false;
    try {
      const next = crudDeleteRow(database, target.sheetKey, rowId);
      applyDatabaseChange(runtime, next);
      return true;
    } catch (error) {
      logWarn('[RuntimeAPI] deleteRow 失败:', error);
      return false;
    }
  };

  const getTableSummaries = (): Array<{ sheetKey: string; name: string; rowCount: number }> => {
    const database = runtime.getCurrentDb();
    return getTableSheets(database).map(({ sheetKey, sheet }) => ({
      sheetKey,
      name: sheet.name,
      rowCount: Math.max(0, (sheet.content?.length ?? 1) - 1),
    }));
  };

  return { updateCell, updateRow, insertRow, deleteRow, getTableSummaries };
}

function restoreGlobalKey(
  target: Record<string, unknown>,
  key: string,
  previous: unknown,
  installed: unknown,
): void {
  if (target[key] !== installed) return;
  if (previous === undefined) delete target[key];
  else target[key] = previous;
}

const SQL_IDENTIFIER_PATTERN = /^[A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5]*$/;

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function buildQueryTableRowsSql(
  database: TableDatabase,
  options: Record<string, unknown>,
): { table: ResolvedSheet; sql: string; params: unknown[] } | { error: string } {
  const target = findSheet(
    database,
    options.sheetKey ?? options.tableName ?? options.table,
  );
  if (!target) {
    const requested = String(options.sheetKey ?? options.tableName ?? options.table ?? '').trim();
    return { error: `queryTableRows: table not found: ${requested}` };
  }
  const sheet = target.sheet as { name?: unknown; content?: unknown[][] };
  const tableName = String(sheet.name ?? '').trim();
  if (!SQL_IDENTIFIER_PATTERN.test(tableName)) {
    return { error: `queryTableRows: invalid table name: ${tableName}` };
  }
  const header = Array.isArray(sheet.content?.[0]) ? sheet.content[0].map((cell) => String(cell ?? '').trim()) : [];
  const resolveColumn = (raw: unknown): string | null => {
    const column = String(raw ?? '').trim();
    if (!column) return null;
    if (column === '*') return '*';
    const match = header.find((name) => name === column)
      ?? header.find((name) => name.toLowerCase() === column.toLowerCase());
    return match && SQL_IDENTIFIER_PATTERN.test(match) ? match : null;
  };
  const rawColumns = Array.isArray(options.columns) && options.columns.length > 0 ? options.columns : ['*'];
  if (rawColumns.includes('*')) {
    // `*` must stand alone; mixed wildcard lists are rejected like the legacy builder.
    if (rawColumns.length > 1) return { error: 'queryTableRows: columns must not mix * with explicit columns.' };
  }
  const columns: string[] = [];
  for (const rawColumn of rawColumns) {
    const resolved = resolveColumn(rawColumn);
    if (!resolved) return { error: `queryTableRows: unknown column ${String(rawColumn ?? '')}` };
    columns.push(resolved === '*' ? '*' : quoteIdentifier(resolved));
  }
  const params: unknown[] = [];
  const filters: string[] = [];
  const addFilter = (columnRaw: unknown, value: unknown): string | null => {
    const column = resolveColumn(columnRaw);
    if (!column) return `queryTableRows: unknown column ${String(columnRaw ?? '')}`;
    if (value === null || value === undefined) {
      filters.push(`${quoteIdentifier(column)} IS NULL`);
    } else {
      filters.push(`${quoteIdentifier(column)} = ?`);
      params.push(value);
    }
    return null;
  };
  const where = options.where;
  if (isPlainObject(where)) {
    for (const [column, value] of Object.entries(where)) {
      const error = addFilter(column, value);
      if (error) return { error };
    }
  } else if (Array.isArray(where)) {
    for (const rawCondition of where) {
      if (!isPlainObject(rawCondition)) return { error: 'queryTableRows: where entries must be objects.' };
      const error = addFilter(rawCondition.column ?? rawCondition.col, rawCondition.value);
      if (error) return { error };
    }
  } else if (where !== undefined) {
    return { error: 'queryTableRows: where must be an object or array.' };
  }
  let orderClause = '';
  const orderRaw = options.orderBy ?? options.order;
  if (typeof orderRaw === 'string' && orderRaw.trim()) {
    const [columnPart, directionPart] = orderRaw.trim().split(/\s+/);
    const column = resolveColumn(columnPart);
    if (!column || column === '*') return { error: `queryTableRows: unknown order column ${columnPart}` };
    const direction = String(directionPart ?? '').toUpperCase();
    if (direction && direction !== 'ASC' && direction !== 'DESC') {
      return { error: `queryTableRows: invalid order direction ${directionPart}` };
    }
    orderClause = ` ORDER BY ${quoteIdentifier(column)}${direction ? ` ${direction}` : ''}`;
  }
  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit >= 0 ? Math.floor(rawLimit) : 100;
  const rawOffset = Number(options.offset);
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
  params.push(limit, offset);
  const whereClause = filters.length > 0 ? ` WHERE ${filters.join(' AND ')}` : '';
  const sql = `SELECT ${columns.join(', ')} FROM ${quoteIdentifier(tableName)}${whereClause}${orderClause} LIMIT ? OFFSET ?`;
  return { table: target, sql, params };
}

export function installGlobalApi(runtime: GlobalApiRuntime): GlobalApiHandle {
  const callbacks = createCallbackNotifier(runtime);
  const unsubscribeTable = runtime.store.on('table-updated', ({ persisted }) => {
    callbacks.notifyTableUpdate({ persisted });
  });

  const readDatabase = (): TableDatabase | Record<string, never> => {
    const database = runtime.getCurrentDb();
    return database ? deepClone(database) : {};
  };

  const getUiSurface = (): RuntimeUiSurface | null => runtime.getUiSurface();

  const importTableAsJson = async (jsonString: unknown): Promise<boolean> => {
    if (typeof jsonString !== 'string' || !jsonString.trim()) return false;
    try {
      const parsed: unknown = JSON.parse(jsonString);
      if (!isPlainObject(parsed)) return false;
      const hasSheet = Object.keys(parsed).some((key) => key.startsWith('sheet_'));
      if (!hasSheet && !isPlainObject(parsed.mate)) return false;
      runtime.setCurrentDb(parsed as TableDatabase);
      return true;
    } catch (error) {
      logWarn('[RuntimeAPI] importTableAsJson 解析失败:', error);
      return false;
    }
  };

  const resolveSqlArgs = (
    sqlOrOptions: unknown,
    params?: unknown[],
    options?: RunSqlOptions,
  ): { sql: string; params?: unknown[]; options?: RunSqlOptions } => {
    if (isPlainObject(sqlOrOptions)) {
      const objectArgs = sqlOrOptions as Record<string, unknown>;
      const sql = String(objectArgs.sql ?? objectArgs.statement ?? objectArgs.query ?? '').trim();
      return {
        sql,
        params: (objectArgs.params as unknown[] | undefined) ?? params,
        options: { ...(options ?? {}), ...objectArgs } as RunSqlOptions,
      };
    }
    return { sql: String(sqlOrOptions ?? '').trim(), params, options };
  };

  const crud = buildTableCrudApi(runtime);
  const api: AutoCardUpdaterApi = {
    getSettings: () => deepClone(runtime.getSettings()),
    updateSettings: (patch, options) => runtime.updateSettings(patch, options),
    saveSettings: () => runtime.saveSettings(),
    reloadSettings: () => runtime.reloadSettings(),
    exportSettings: () => runtime.settings.exportSettingsJson(),
    importSettings: (json) => runtime.settings.importSettingsJson(json),

    getCurrentTableData: readDatabase,
    exportTableAsJson: readDatabase,
    importTableAsJson,
    restoreTableAsJson: (jsonString) => importTableAsJson(jsonString),
    triggerUpdate: () => runtime.runManualUpdate(),
    exportTableSnapshotsAtMessages: (messageIndices) => runtime.exportTableSnapshotsAtMessages(messageIndices),

    ...crud,

    manualUpdate: () => runtime.runManualUpdate(),
    refreshWorldbook: () => runtime.syncWorldbookNow(),
    syncWorldbookEntries: () => runtime.syncWorldbookNow(),
    refreshDataAndWorldbook: async () => {
      await runtime.refreshDatabase();
      return runtime.syncWorldbookNow();
    },

    runSql: (sql, params, options) => runtime.runSql(sql, params, options),
    executeSql: (sqlOrOptions, params, options) => {
      const resolved = resolveSqlArgs(sqlOrOptions, params, options);
      return runtime.runSql(resolved.sql, resolved.params, resolved.options);
    },
    executeSqlQuery: (sql, params) => runtime.runSql(sql, params, { mode: 'query' }),
    executeSqlMutation: (sql, params, options) => runtime.runSql(sql, params, { ...(options ?? {}), mode: 'mutation' }),
    executeSqlBatch: (statements, options) => {
      if (!Array.isArray(statements)) {
        return Promise.resolve({ success: false as const, error: 'executeSqlBatch: statements 必须是数组。' });
      }
      const sql = statements.map((item) => String(item ?? '').trim()).filter(Boolean).join(';\n');
      return runtime.runSql(sql, undefined, { ...(options ?? {}), mode: 'mutation' });
    },
    getLastSqlApiError: () => runtime.getLastSqlError(),

    getStatus: () => {
      const state = runtime.store.getState();
      const scope = runtime.getChatScope();
      return {
        initialized: true,
        chatId: scope.chatId || state.currentChatId,
        isolationKey: scope.isolationKey,
        hasDatabase: state.currentDb !== null,
        isUpdating: state.isUpdating,
        updateProgress: state.updateProgress,
        autoLoopState: state.autoLoopState,
        flightMode: state.flightMode,
        lastError: state.lastError,
        chatChangeEpoch: state.chatChangeEpoch,
        stopEpoch: state.stopEpoch,
        version: readBuildVersion(),
      };
    },
    getVersion: () => readBuildVersion(),

    openVisualizer: async () => {
      const surface = getUiSurface();
      if (!surface) return false;
      try {
        return await surface.openVisualizer();
      } catch (error) {
        logWarn('[RuntimeAPI] openVisualizer 失败:', error);
        return false;
      }
    },
    openSettings: async () => {
      const surface = getUiSurface();
      if (!surface) return false;
      try {
        return await surface.openSettings();
      } catch (error) {
        logWarn('[RuntimeAPI] openSettings 失败:', error);
        return false;
      }
    },
    togglePanel: async () => {
      const surface = getUiSurface();
      if (!surface) return false;
      try {
        if (surface.togglePanel) return Boolean(await surface.togglePanel());
        return await surface.openSettings();
      } catch (error) {
        logWarn('[RuntimeAPI] togglePanel 失败:', error);
        return false;
      }
    },
    stopAll: () => runtime.stopAll(),
    cancelContentOptimization: () => runtime.cancelOptimization(),

    registerTableUpdateCallback: (callback) => callbacks.registerTableUpdateCallback(callback),
    unregisterTableUpdateCallback: (callback) => callbacks.unregisterTableUpdateCallback(callback),
    _notifyTableUpdate: (meta) => callbacks.notifyTableUpdate({ persisted: meta?.persisted !== false }),
    registerTableFillStartCallback: (callback) => callbacks.registerTableFillStartCallback(callback),
    unregisterTableFillStartCallback: (callback) => callbacks.unregisterTableFillStartCallback(callback),
    _notifyTableFillStart: () => callbacks.notifyTableFillStart(),

    getUpdateConfigParams: () => {
      const settings = runtime.getSettings();
      return {
        autoUpdateThreshold: settings.autoUpdateThreshold ?? 3,
        autoUpdateFrequency: settings.autoUpdateFrequency ?? 1,
        updateBatchSize: settings.updateBatchSize ?? 3,
        autoUpdateTokenThreshold: settings.autoUpdateTokenThreshold ?? 0,
        tableFillMinResponseLength: settings.tableFillMinResponseLength ?? 0,
      };
    },
    setUpdateConfigParams: (params) => {
      if (!isPlainObject(params)) return false;
      const numericFields = [
        'autoUpdateThreshold',
        'autoUpdateFrequency',
        'updateBatchSize',
        'autoUpdateTokenThreshold',
        'tableFillMinResponseLength',
      ] as const;
      const patch: Record<string, number> = {};
      for (const field of numericFields) {
        const raw = params[field];
        if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
        if (field === 'autoUpdateFrequency' || field === 'updateBatchSize') {
          if (raw < 1) continue;
          patch[field] = Math.floor(raw);
        } else {
          if (raw < 0) continue;
          patch[field] = Math.floor(raw);
        }
      }
      if (Object.keys(patch).length === 0) return false;
      const result = runtime.updateSettings(patch, { source: 'api-update-config' });
      return result.ok;
    },
    getManualSelectedTables: () => {
      const settings = runtime.getSettings();
      return {
        selectedTables: Array.isArray(settings.manualSelectedTables) ? [...settings.manualSelectedTables] : [],
        hasManualSelection: Boolean(settings.hasManualSelection),
      };
    },
    setManualSelectedTables: (sheetKeys) => {
      if (!Array.isArray(sheetKeys)) return false;
      const available = new Set(crud.getTableSummaries().map((item) => item.sheetKey));
      const validKeys = sheetKeys
        .map((key) => String(key ?? '').trim())
        .filter((key) => key && (available.size === 0 || available.has(key)));
      const result = runtime.transactSettings(['manualSelectedTables', 'hasManualSelection'], (settings) => {
        settings.manualSelectedTables = validKeys;
        settings.hasManualSelection = true;
      });
      return result.ok;
    },
    clearManualSelectedTables: () => {
      const result = runtime.transactSettings(['manualSelectedTables', 'hasManualSelection'], (settings) => {
        settings.manualSelectedTables = [];
        settings.hasManualSelection = false;
      });
      return result.ok;
    },

    callAI: async (messages, options = {}) => {
      if (!Array.isArray(messages) || messages.length === 0) {
        logWarn('[RuntimeAPI] callAI: messages must be a non-empty array');
        return null;
      }
      const optionRecord = isPlainObject(options) ? options : {};
      const forbiddenKeys = ['apiConfig', 'apiKey', 'url', 'requestHeaders', 'bodyParams', 'excludeBodyParams', 'tavernProfile', 'model', 'temperature', 'stream'];
      const passedKeys = Object.keys(optionRecord).filter((key) => key !== 'presetName' && key !== 'max_tokens' && key !== 'maxTokens');
      if (passedKeys.some((key) => forbiddenKeys.includes(key))) {
        logWarn('[RuntimeAPI] callAI: options 包含禁止的配置字段，已拒绝');
        return null;
      }
      if (!runtime.callAi) return null;
      try {
        return await runtime.callAi(messages, optionRecord);
      } catch (error) {
        logWarn('[RuntimeAPI] callAI 调用失败:', error);
        return null;
      }
    },
    getTableTemplate: (options = {}) => {
      const template = runtime.getTableTemplate?.(isPlainObject(options) ? options : {}) ?? null;
      return template ? deepClone(template) : null;
    },
    switchTemplatePreset: async (presetName, options = {}) => {
      if (!runtime.switchTemplatePreset) {
        return { success: false, scope: 'global', message: '模板预设服务不可用。' };
      }
      try {
        return await runtime.switchTemplatePreset(presetName, isPlainObject(options) ? options : {});
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logWarn('[RuntimeAPI] switchTemplatePreset 失败:', error);
        return { success: false, scope: 'global', message: `模板预设切换失败：${message}`, error: message };
      }
    },
    getTemplatePresetNames: () => {
      try {
        return runtime.getTemplatePresetNames?.() ?? [];
      } catch (error) {
        logWarn('[RuntimeAPI] getTemplatePresetNames 失败:', error);
        return [];
      }
    },
    getPlotPresets: () => {
      const presets = runtime.getSettings().plotSettings?.promptPresets;
      return Array.isArray(presets) ? deepClone(presets) : [];
    },
    getPlotPresetNames: () => {
      const presets = runtime.getSettings().plotSettings?.promptPresets;
      return Array.isArray(presets)
        ? presets.map((preset) => String((preset as { name?: unknown })?.name ?? '')).filter(Boolean)
        : [];
    },
    switchPlotPreset: (presetName) => {
      if (presetName === undefined || presetName === null) return false;
      const name = String(presetName).trim();
      const presets = runtime.getSettings().plotSettings?.promptPresets;
      const target = Array.isArray(presets)
        ? presets.find((preset) => String((preset as { name?: unknown })?.name ?? '').trim() === name)
        : undefined;
      if (!target) return false;
      const chatKey = runtime.getChatScope().chatId || 'unknown_chat';
      const result = runtime.transactSettings(['plotSettings', 'plotPresetBindings'], (settings) => {
        settings.plotSettings.name = name;
        settings.plotSettings.lastUsedPresetName = name;
        settings.plotPresetBindings = {
          ...(settings.plotPresetBindings ?? {}),
          [chatKey]: { presetName: name, source: 'api', isExplicit: true, updatedAt: Date.now() },
        };
      });
      return result.ok;
    },
    getApiPresets: () => {
      logWarn('[RuntimeAPI] getApiPresets: 已弃用，公开 API 不再暴露预设内容，请使用 callAI');
      return [];
    },
    saveApiPreset: () => {
      logWarn('[RuntimeAPI] saveApiPreset: 已弃用，公开 API 不再允许外部保存 API 预设');
      return false;
    },
    deleteApiPreset: () => {
      logWarn('[RuntimeAPI] deleteApiPreset: 已弃用，公开 API 不再允许外部删除 API 预设');
      return false;
    },
    loadApiPreset: () => {
      logWarn('[RuntimeAPI] loadApiPreset: 已弃用，公开 API 不再允许外部加载 API 预设');
      return false;
    },
    queryTableRows: async (options = {}) => {
      if (!isPlainObject(options)) return null;
      const database = runtime.getCurrentDb() ?? await runtime.refreshDatabase();
      if (!database) return null;
      const built = buildQueryTableRowsSql(database, options);
      if ('error' in built) {
        logWarn('[RuntimeAPI] queryTableRows 参数无效:', built.error);
        return null;
      }
      const result = await runtime.runSql(built.sql, built.params, { mode: 'query' });
      return result.success ? result : null;
    },
    getStoryContext: (maxTurns = 3) => {
      try {
        const chat = runtime.getChatGateway().getChatMessages();
        const limit = Number.isFinite(Number(maxTurns)) && Number(maxTurns) > 0 ? Math.floor(Number(maxTurns)) : 3;
        const messages: string[] = [];
        for (let index = chat.length - 1; index >= 0 && messages.length < limit; index -= 1) {
          const message = chat[index];
          if (isAiFloor(message) && typeof message?.mes === 'string' && message.mes) {
            messages.unshift(message.mes);
          }
        }
        return messages.join('\n\n');
      } catch (error) {
        logWarn('[RuntimeAPI] getStoryContext 失败:', error);
        return '';
      }
    },
    resetAllDefaults: async () => {
      try {
        return (await runtime.resetAllDefaults?.()) ?? false;
      } catch (error) {
        logWarn('[RuntimeAPI] resetAllDefaults 失败:', error);
        return false;
      }
    },
    exportCombinedSettings: async () => {
      try {
        return (await runtime.exportCombinedSettings?.()) ?? false;
      } catch (error) {
        logWarn('[RuntimeAPI] exportCombinedSettings 失败:', error);
        return false;
      }
    },
    importCombinedSettings: async (payload) => {
      try {
        return (await runtime.importCombinedSettings?.(payload)) ?? false;
      } catch (error) {
        logWarn('[RuntimeAPI] importCombinedSettings 失败:', error);
        return false;
      }
    },
    deleteInjectedEntries: async () => {
      try {
        return (await runtime.deleteInjectedEntries?.()) ?? false;
      } catch (error) {
        logWarn('[RuntimeAPI] deleteInjectedEntries 失败:', error);
        return false;
      }
    },
    exportJsonData: async () => {
      try {
        return (await runtime.exportJsonData?.()) ?? false;
      } catch (error) {
        logWarn('[RuntimeAPI] exportJsonData 失败:', error);
        return false;
      }
    },
    exportTemplate: async (options = {}) => {
      try {
        return (await runtime.exportTemplate?.(isPlainObject(options) ? options : {})) ?? false;
      } catch (error) {
        logWarn('[RuntimeAPI] exportTemplate 失败:', error);
        return false;
      }
    },
    importTemplate: async (input, options = {}) => {
      try {
        return (await runtime.importTemplate?.(input, isPlainObject(options) ? options : {})) ?? false;
      } catch (error) {
        logWarn('[RuntimeAPI] importTemplate 失败:', error);
        return false;
      }
    },
  };

  const hostWindow = getHostWindow() as unknown as Record<string, unknown>;
  const globalObject = globalThis as unknown as Record<string, unknown>;
  const previousWindowApi = hostWindow[GLOBAL_API_NAME];
  const previousGlobalApi = globalObject === hostWindow ? previousWindowApi : globalObject[GLOBAL_API_NAME];
  hostWindow[GLOBAL_API_NAME] = api;
  if (globalObject !== hostWindow) globalObject[GLOBAL_API_NAME] = api;

  const interceptor = createGenerateInterceptor(runtime.getInterceptorDeps());
  const previousWindowInterceptor = hostWindow[GENERATE_INTERCEPTOR_NAME];
  const previousGlobalInterceptor = globalObject === hostWindow
    ? previousWindowInterceptor
    : globalObject[GENERATE_INTERCEPTOR_NAME];
  const uninstallGlobalInterceptor = interceptor.install();
  if (globalObject !== hostWindow) {
    hostWindow[GENERATE_INTERCEPTOR_NAME] = interceptor.prepareCompletion;
  }

  let disposed = false;
  return {
    api,
    interceptor,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribeTable();
      callbacks.dispose();
      uninstallGlobalInterceptor();
      restoreGlobalKey(hostWindow, GLOBAL_API_NAME, previousWindowApi, api);
      if (globalObject !== hostWindow) restoreGlobalKey(globalObject, GLOBAL_API_NAME, previousGlobalApi, api);
      restoreGlobalKey(hostWindow, GENERATE_INTERCEPTOR_NAME, previousWindowInterceptor, interceptor.prepareCompletion);
      if (globalObject !== hostWindow) {
        restoreGlobalKey(globalObject, GENERATE_INTERCEPTOR_NAME, previousGlobalInterceptor, interceptor.prepareCompletion);
      }
    },
  };
}
