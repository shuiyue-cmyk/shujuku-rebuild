/**
 * app/api/table-public-api.ts — Public callbacks, core data & history,
 * `st-acu-visualizer`-compatible CRUD, and v2 identity-based table locks.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 * ES2020-compatible for both root `tsconfig.json` and `tsconfig.vnext.json`.
 */

import {
  deepCloneTableCatalog,
  getSortedSheets,
  type TableCatalog,
  type TableCellValue,
  type TableRow,
  type TableSheet,
} from '../../core/table-model';
import {
  emptyLockBucket,
  getLockScopeKey,
  makeCellLockKey,
  normalizeLockBucket,
  resolveLockStateForSheet,
} from '../../domain/table/table-lock-manager';
import type { TableLockBucket } from '../../domain/contracts';
import { hydrateCatalogToSqlite } from '../../infra/sqlite/schema-hydrator';
import type { PublicApiMethod, UdbAppServices } from '../contracts';
import {
  applyTemplateCatalogToTable,
  buildEmptyRow,
  createMinimalCatalogFromRaw,
  getActiveIsolationCode,
  isPlainCatalogObject,
  isPlainRecord,
  logPublicApiError,
  resolveColumnEntry,
  resolveConfiguredInjectionTarget,
  resolvePersistedManualSelection,
  resolveSheetTarget,
  toBooleanOption,
  toTableCellValue,
  type PublicApiSharedState,
} from './helpers';

export interface TableUpdateNotifyMeta {
  readonly persisted: boolean;
}

export type TableUpdateCallback = (data: TableCatalog | Record<string, never>, meta: TableUpdateNotifyMeta) => void;
export type TableFillStartCallback = () => void;

export type PublicTableHistoryResult =
  | { readonly success: true; readonly snapshots: Array<{ readonly messageIndex: number; readonly data: TableCatalog }> }
  | {
      readonly success: false;
      readonly code: 'invalid_message_indices' | 'host_unavailable' | 'context_changed' | 'replay_failed';
      readonly error: string;
    };

export interface PublicTableLockStateView {
  readonly rows: number[];
  readonly cols: number[];
  readonly cells: string[];
}

export interface TablePublicApiBundle {
  readonly methods: Record<string, PublicApiMethod>;
  readonly notifyTableUpdate: (persisted?: boolean) => void;
  readonly notifyTableFillStart: () => void;
  readonly subscribeToTableEvents: () => () => void;
  /**
   * Runs `fn` with domain `onTableUpdated` forwarding suppressed (PR-38):
   * used by the SQL facade so `skipNotify: true` yields zero callbacks and
   * a normal mutation yields exactly one (the domain event itself).
   */
  readonly runWithSuppressedTableUpdateNotify: <T>(fn: () => Promise<T>) => Promise<T>;
}

// PR-34: legacy callers place write options inside the row-data object;
// every one of these keys must be stripped before column resolution.
const ROW_DATA_OPTION_KEYS: ReadonlySet<string> = new Set([
  'isImportMode',
  'skipChatSave',
  'skipSave',
  'skipNotify',
  'silent',
  'isSilent',
  'suppressNotify',
  'suppressNotification',
]);

function stripRowOptionKeys(rowData: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rowData)) {
    if (!ROW_DATA_OPTION_KEYS.has(key)) {
      out[key] = value;
    }
  }
  return out;
}

function normalizeRowIdText(value: TableCellValue | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseRowIndexArg(value: unknown): number | null {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) {
    return null;
  }
  return numeric;
}

function shouldPersistImport(options: unknown): boolean {
  if (!isPlainRecord(options)) return true;
  if (options['persist'] === false || options['runtimeOnly'] === true) return false;
  const mode = String(options['mode'] ?? options['source'] ?? '').trim().toLowerCase();
  return !(
    mode === 'restore' ||
    mode === 'runtime' ||
    mode === 'runtime-only' ||
    mode === 'delete-layer-restore'
  );
}

function rowIdAtDataIndex(sheet: TableSheet | null, dataRowIndex: number): string | null {
  if (!sheet || !Number.isInteger(dataRowIndex) || dataRowIndex < 0) return null;
  const row = sheet.content[dataRowIndex + 1];
  if (!Array.isArray(row)) return null;
  return normalizeRowIdText(row[0]);
}

function colNameAtDataIndex(sheet: TableSheet | null, dataColIndex: number): string | null {
  if (!sheet || !Number.isInteger(dataColIndex) || dataColIndex < 0) return null;
  const headers = sheet.content[0];
  if (!Array.isArray(headers)) return null;
  const raw = headers[dataColIndex + 1];
  if (raw === null || raw === undefined) return null;
  const name = String(raw);
  return name.length > 0 ? name : null;
}

function cloneBucket(bucket: TableLockBucket): {
  rows: Set<string>;
  cols: Set<string>;
  cells: Map<string, [string, string]>;
} {
  const rows = new Set<string>(bucket.rowIds);
  const cols = new Set<string>(bucket.colNames);
  const cells = new Map<string, [string, string]>();
  for (const pair of bucket.cells) {
    cells.set(makeCellLockKey(pair[0], pair[1]), [pair[0], pair[1]]);
  }
  return { rows, cols, cells };
}

function buildBucket(state: {
  rows: ReadonlySet<string>;
  cols: ReadonlySet<string>;
  cells: ReadonlyMap<string, readonly [string, string]>;
}): TableLockBucket {
  const cells: [string, string][] = [];
  for (const pair of state.cells.values()) {
    cells.push([pair[0], pair[1]]);
  }
  return {
    v: 2,
    rowIds: Array.from(state.rows),
    colNames: Array.from(state.cols),
    cells,
  };
}

function buildSyntheticIndexKey(dataRowIndex: number): string {
  return `__idx_${dataRowIndex}`;
}

function buildSyntheticColKey(dataColIndex: number): string {
  return `__col_${dataColIndex}`;
}

interface FillBatchRunner {
  runFillBatch(request?: { mode?: 'manual'; targetSheetKeys?: readonly string[] }): Promise<{ ok: boolean }>;
}

export function createTablePublicApi(
  services: UdbAppServices,
  sharedState?: PublicApiSharedState,
): TablePublicApiBundle {
  // Instance-scoped callback registries & re-entrancy coalescing flags (ZERO globals!)
  const tableUpdateCallbacks: TableUpdateCallback[] = [];
  const tableFillStartCallbacks: TableFillStartCallback[] = [];
  let isNotifyingTableUpdate = false;
  let hasPendingUpdateNotification = false;
  let pendingHasUnpersisted = false;

  // Instance-scoped synchronous lock overlay so sync lockTable* calls are immediately
  // visible to getTableLockState() and CRUD lock guards while settings.withWrite flushes.
  const pendingLockOverlay = new Map<string, TableLockBucket>();
  const pendingSpecialLockOverlay = new Map<string, boolean>();
  let overlayLockSeq = 0;
  let overlaySpecialSeq = 0;
  let suppressTableUpdateDepth = 0;
  // Legacy `isAutoUpdatingCard` parity: triggerUpdate/manualUpdate are
  // mutually exclusive while a fill batch is in flight.
  let isTriggerUpdateRunning = false;

  const isSkipNotifyOption = (source: unknown): boolean => {
    if (!isPlainRecord(source)) return false;
    return toBooleanOption(
      source['skipNotify'] ?? source['silent'] ?? source['isSilent']
      ?? source['suppressNotify'] ?? source['suppressNotification'],
    );
  };

  // PR-34 (master `parseMutationOptions_ACU`): first-defined wins across
  // the options object first, then the row-data object.
  const isSkipChatSaveOption = (options: unknown, rowData?: unknown): boolean => {
    const optRecord = isPlainRecord(options) ? options : null;
    const rowRecord = isPlainRecord(rowData) ? rowData : null;
    const candidate = optRecord?.['skipChatSave'] ?? optRecord?.['skipSave'] ?? optRecord?.['isImportMode']
      ?? rowRecord?.['skipChatSave'] ?? rowRecord?.['skipSave'] ?? rowRecord?.['isImportMode'];
    return toBooleanOption(candidate);
  };

  const allocateNextRowIdForSheet = (sheet: TableSheet): number => {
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
  };

  /**
   * Runtime-only catalog apply for `skipChatSave` CRUD (PR-34): commits the
   * slot into the in-memory chat and reloads the domain session WITHOUT
   * calling `host.saveChat()`, mirroring the SQL facade's runtime-only path.
   * `loadChatSession` emits no table-updated event, so callers notify once
   * manually with `persisted: false`.
   */
  const applyRuntimeOnlyCatalog = async (
    nextCatalog: TableCatalog,
    previousCatalog: TableCatalog | null,
  ): Promise<boolean> => {
    const chat = services.host.getChat();
    const targetIndex = chat.length > 0 ? chat.length - 1 : 0;
    const isolationKey = getActiveIsolationCode(services);
    services.persistence.commitSlot(chat, targetIndex, isolationKey, nextCatalog, {
      source: 'import',
      previousCatalog: previousCatalog ?? undefined,
      forceSnapshot: true,
      skipIfUnchanged: false,
    });
    try {
      await services.table.loadChatSession(isolationKey);
    } catch (error) {
      logPublicApiError('applyRuntimeOnlyCatalog', error);
      hydrateCatalogToSqlite(services.sqliteEngine, nextCatalog);
      return false;
    }
    return true;
  };

  const withOptionalSuppressNotify = async <T>(suppress: boolean, fn: () => Promise<T>): Promise<T> => {
    if (!suppress) return fn();
    suppressTableUpdateDepth += 1;
    try {
      return await fn();
    } finally {
      suppressTableUpdateDepth = Math.max(0, suppressTableUpdateDepth - 1);
    }
  };

  const currentLockScopeKey = (): string => {
    const session = services.table.getSessionState();
    return getLockScopeKey(session.chatId ?? services.host.getChatId(), getActiveIsolationCode(services));
  };

  const lockOverlayKey = (scopeKey: string, sheetKey: string): string => `${scopeKey}\u0000${sheetKey}`;

  const getCurrentSheet = (sheetKey: string): TableSheet | null => {
    const catalog = services.table.getCatalog();
    const target = resolveSheetTarget(catalog, sheetKey);
    return target && target.sheetKey === sheetKey ? target.sheet : target?.sheet ?? null;
  };

  const readBucketForSheet = (sheetKey: string): TableLockBucket => {
    const scopeKey = currentLockScopeKey();
    const overlay = pendingLockOverlay.get(lockOverlayKey(scopeKey, sheetKey));
    const sheet = getCurrentSheet(sheetKey) ?? undefined;
    if (overlay) {
      return normalizeLockBucket(overlay, sheet);
    }
    const profile = services.settings.getActiveProfile();
    const rawBucket = profile.tableUpdateLocks[scopeKey]?.[sheetKey];
    return normalizeLockBucket(rawBucket, sheet);
  };

  const persistBucketForSheet = (sheetKey: string, nextBucket: TableLockBucket): void => {
    const scopeKey = currentLockScopeKey();
    const oKey = lockOverlayKey(scopeKey, sheetKey);
    const seq = ++overlayLockSeq;
    const isolationCode = services.settings.getActiveIsolationCode();
    pendingLockOverlay.set(oKey, nextBucket);

    void services.settings
      .withWrite(draft => {
        const profile = draft.profiles[isolationCode];
        if (!profile) return;
        const scopeMap = profile.tableUpdateLocks[scopeKey] ?? {};
        scopeMap[sheetKey] = nextBucket;
        profile.tableUpdateLocks[scopeKey] = scopeMap;
      })
      .then(res => {
        if (!res.ok) {
          // Dropping the overlay in `finally` rolls the sync view back to the
          // last persisted bucket.
          logPublicApiError('persistTableLock', res.error ?? 'settings write failed');
        }
      })
      .catch(error => {
        logPublicApiError('persistTableLock', error);
      })
      .finally(() => {
        if (overlayLockSeq === seq) {
          pendingLockOverlay.delete(oKey);
        }
      });
  };

  const resolveLockStateView = (sheetKey: string): PublicTableLockStateView => {
    const sheet = getCurrentSheet(sheetKey);
    const bucket = readBucketForSheet(sheetKey);
    if (sheet) {
      const resolved = resolveLockStateForSheet(bucket, sheet);
      const rows = Array.from(resolved.rows);
      const cols = Array.from(resolved.cols);
      const cells = Array.from(resolved.cellIndices);

      // Include any synthetic fallback entries created before sheet hydration
      for (const rowId of bucket.rowIds) {
        const m = /^__idx_(\d+)$/.exec(rowId);
        if (m) {
          const idx = Number(m[1]);
          if (Number.isInteger(idx) && !resolved.rows.has(idx)) rows.push(idx);
        }
      }
      for (const colName of bucket.colNames) {
        const m = /^__col_(\d+)$/.exec(colName);
        if (m) {
          const idx = Number(m[1]);
          if (Number.isInteger(idx) && !resolved.cols.has(idx)) cols.push(idx);
        }
      }
      for (const [rId, cName] of bucket.cells) {
        const rm = /^__idx_(\d+)$/.exec(rId);
        const cm = /^__col_(\d+)$/.exec(cName);
        if (rm && cm) {
          const key = `${rm[1]}:${cm[1]}`;
          if (!resolved.cellIndices.has(key)) cells.push(key);
        }
      }
      return { rows, cols, cells };
    }

    const rows: number[] = [];
    const cols: number[] = [];
    const cells: string[] = [];
    for (const rowId of bucket.rowIds) {
      const m = /^__idx_(\d+)$/.exec(rowId);
      if (m) rows.push(Number(m[1]));
    }
    for (const colName of bucket.colNames) {
      const m = /^__col_(\d+)$/.exec(colName);
      if (m) cols.push(Number(m[1]));
    }
    for (const [rId, cName] of bucket.cells) {
      const rm = /^__idx_(\d+)$/.exec(rId);
      const cm = /^__col_(\d+)$/.exec(cName);
      if (rm && cm) cells.push(`${rm[1]}:${cm[1]}`);
    }
    return { rows, cols, cells };
  };

  const checkCrudLockViolation = (
    sheetKey: string,
    sheet: TableSheet,
    rowIndexOneBased: number,
    colNames: readonly string[] | null,
    kind: 'update' | 'delete',
  ): string | null => {
    const bucket = readBucketForSheet(sheetKey);
    const resolved = resolveLockStateForSheet(bucket, sheet);
    const row = sheet.content[rowIndexOneBased];
    const rowId = normalizeRowIdText(row?.[0]);
    if (!rowId) return null;

    if (resolved.rowIds.has(rowId) || resolved.rows.has(rowIndexOneBased - 1)) {
      return `Row "${rowId}" is locked.`;
    }

    if (kind === 'delete') {
      for (const [cellRowId, cellColName] of resolved.cells) {
        if (cellRowId === rowId) {
          return `Row "${rowId}" contains locked cell "${cellColName}" and cannot be deleted.`;
        }
      }
      return null;
    }

    if (colNames) {
      for (const colName of colNames) {
        if (resolved.colNames.has(colName)) {
          return `Column "${colName}" is locked.`;
        }
        if (resolved.cellKeys.has(makeCellLockKey(rowId, colName))) {
          return `Cell (${rowId}, "${colName}") is locked.`;
        }
      }
    }
    return null;
  };

  const notifyOnce = (meta: TableUpdateNotifyMeta): void => {
    if (tableUpdateCallbacks.length === 0) return;
    const snapshot = tableUpdateCallbacks.slice();
    const catalog = services.table.getCatalog();
    const payload: TableCatalog | Record<string, never> = catalog
      ? deepCloneTableCatalog(catalog)
      : {};
    for (const callback of snapshot) {
      try {
        callback(payload, { persisted: meta.persisted });
      } catch {
        // Isolate misbehaving third-party listeners
      }
    }
  };

  const notifyTableUpdate = (persisted = true): void => {
    const meta: TableUpdateNotifyMeta = { persisted: persisted !== false };
    if (isNotifyingTableUpdate) {
      hasPendingUpdateNotification = true;
      if (!meta.persisted) {
        pendingHasUnpersisted = true;
      }
      return;
    }

    isNotifyingTableUpdate = true;
    try {
      hasPendingUpdateNotification = false;
      pendingHasUnpersisted = false;
      notifyOnce(meta);

      if (hasPendingUpdateNotification) {
        hasPendingUpdateNotification = false;
        const followUpMeta: TableUpdateNotifyMeta = {
          persisted: !pendingHasUnpersisted,
        };
        pendingHasUnpersisted = false;
        notifyOnce(followUpMeta);
      }
    } finally {
      isNotifyingTableUpdate = false;
    }
  };

  const notifyTableFillStart = (): void => {
    const snapshot = tableFillStartCallbacks.slice();
    for (const callback of snapshot) {
      try {
        callback();
      } catch {
        // Isolate misbehaving third-party listeners
      }
    }
  };

  const subscribeToTableEvents = (): (() => void) => {
    const unsubUpdate = services.table.onTableUpdated(event => {
      if (suppressTableUpdateDepth > 0) return;
      notifyTableUpdate(event.persisted);
    });
    const unsubFillStart = services.table.onFillStart(() => {
      notifyTableFillStart();
    });
    return () => {
      unsubUpdate();
      unsubFillStart();
    };
  };

  const importTableAsJsonImpl = async (jsonString: unknown, options?: unknown): Promise<boolean> => {
    if (typeof jsonString !== 'string' || jsonString.trim() === '') {
      return false;
    }
    try {
      const parsed: unknown = JSON.parse(jsonString);
      if (!isPlainCatalogObject(parsed)) {
        // PR-33: never wipe live tables with an empty/malformed catalog.
        logPublicApiError(
          'importTableAsJson',
          '导入数据缺少关键结构：必须包含至少一个有效的 "sheet_..." 表格条目（已拒绝空目录覆盖）。',
        );
        return false;
      }
      const catalog = createMinimalCatalogFromRaw(parsed as Record<string, unknown>);
      const persist = shouldPersistImport(options);

      if (!persist) {
        // Runtime-only restore must update TableDomain's in-memory catalog
        // (via its unified apply path), not just SQLite — otherwise the next
        // CRUD/fill based on the stale in-memory catalog overwrites the
        // restored data. The domain event is suppressed so subscribers still
        // see exactly one `persisted: false` notification.
        const applied = await withOptionalSuppressNotify(true, () =>
          applyTemplateCatalogToTable(services, catalog, false),
        );
        if (!applied) {
          hydrateCatalogToSqlite(services.sqliteEngine, catalog);
        }
        notifyTableUpdate(false);
        return true;
      }

      const chat = services.host.getChat();
      const targetIndex = chat.length > 0 ? chat.length - 1 : 0;
      const isolationKey = getActiveIsolationCode(services);
      const previousCatalog = services.table.getCatalog();
      const commit = services.persistence.commitSlot(chat, targetIndex, isolationKey, catalog, {
        source: 'import',
        previousCatalog,
        forceSnapshot: true,
        skipIfUnchanged: false,
      });
      if (commit.written) {
        await services.host.saveChat();
      }
      await services.table.loadChatSession(isolationKey);
      notifyTableUpdate(commit.written);
      return true;
    } catch (error) {
      logPublicApiError('importTableAsJson', error);
      return false;
    }
  };

  const setRowLockIdentity = (
    sheetKey: string,
    rowIndex: number,
    mode: 'add' | 'remove' | 'toggle',
  ): boolean => {
    if (!sheetKey || !Number.isInteger(rowIndex) || rowIndex < 0) return false;
    const sheet = getCurrentSheet(sheetKey);
    const key = rowIdAtDataIndex(sheet, rowIndex) ?? buildSyntheticIndexKey(rowIndex);
    const state = cloneBucket(readBucketForSheet(sheetKey));
    if (mode === 'add') {
      state.rows.add(key);
    } else if (mode === 'remove') {
      state.rows.delete(key);
      state.rows.delete(buildSyntheticIndexKey(rowIndex));
    } else {
      if (state.rows.has(key)) {
        state.rows.delete(key);
      } else {
        state.rows.add(key);
      }
    }
    persistBucketForSheet(sheetKey, buildBucket(state));
    return true;
  };

  const setColLockIdentity = (
    sheetKey: string,
    colIndex: number,
    mode: 'add' | 'remove' | 'toggle',
  ): boolean => {
    if (!sheetKey || !Number.isInteger(colIndex) || colIndex < 0) return false;
    const sheet = getCurrentSheet(sheetKey);
    const key = colNameAtDataIndex(sheet, colIndex) ?? buildSyntheticColKey(colIndex);
    const state = cloneBucket(readBucketForSheet(sheetKey));
    if (mode === 'add') {
      state.cols.add(key);
    } else if (mode === 'remove') {
      state.cols.delete(key);
      state.cols.delete(buildSyntheticColKey(colIndex));
    } else {
      if (state.cols.has(key)) {
        state.cols.delete(key);
      } else {
        state.cols.add(key);
      }
    }
    persistBucketForSheet(sheetKey, buildBucket(state));
    return true;
  };

  const setCellLockIdentity = (
    sheetKey: string,
    rowIndex: number,
    colIndex: number,
    mode: 'add' | 'remove' | 'toggle',
  ): boolean => {
    if (
      !sheetKey ||
      !Number.isInteger(rowIndex) ||
      rowIndex < 0 ||
      !Number.isInteger(colIndex) ||
      colIndex < 0
    ) {
      return false;
    }
    const sheet = getCurrentSheet(sheetKey);
    const rowKey = rowIdAtDataIndex(sheet, rowIndex) ?? buildSyntheticIndexKey(rowIndex);
    const colKey = colNameAtDataIndex(sheet, colIndex) ?? buildSyntheticColKey(colIndex);
    const cellKey = makeCellLockKey(rowKey, colKey);
    const state = cloneBucket(readBucketForSheet(sheetKey));
    if (mode === 'add') {
      state.cells.set(cellKey, [rowKey, colKey]);
    } else if (mode === 'remove') {
      state.cells.delete(cellKey);
      state.cells.delete(makeCellLockKey(buildSyntheticIndexKey(rowIndex), buildSyntheticColKey(colIndex)));
    } else {
      if (state.cells.has(cellKey)) {
        state.cells.delete(cellKey);
      } else {
        state.cells.set(cellKey, [rowKey, colKey]);
      }
    }
    persistBucketForSheet(sheetKey, buildBucket(state));
    return true;
  };

  const methods: Record<string, PublicApiMethod> = {
    // ── Callback Group ──────────────────────────────────────────────────────
    registerTableUpdateCallback(callback: unknown): void {
      if (typeof callback === 'function' && !tableUpdateCallbacks.includes(callback as TableUpdateCallback)) {
        tableUpdateCallbacks.push(callback as TableUpdateCallback);
      }
    },

    unregisterTableUpdateCallback(callback: unknown): void {
      const idx = tableUpdateCallbacks.indexOf(callback as TableUpdateCallback);
      if (idx > -1) {
        tableUpdateCallbacks.splice(idx, 1);
      }
    },

    _notifyTableUpdate(meta?: unknown): void {
      const persisted = isPlainRecord(meta) ? meta['persisted'] !== false : true;
      notifyTableUpdate(persisted);
    },

    registerTableFillStartCallback(callback: unknown): void {
      if (typeof callback === 'function' && !tableFillStartCallbacks.includes(callback as TableFillStartCallback)) {
        tableFillStartCallbacks.push(callback as TableFillStartCallback);
      }
    },

    unregisterTableFillStartCallback(callback: unknown): void {
      const idx = tableFillStartCallbacks.indexOf(callback as TableFillStartCallback);
      if (idx > -1) {
        tableFillStartCallbacks.splice(idx, 1);
      }
    },

    _notifyTableFillStart(): void {
      notifyTableFillStart();
    },

    // ── Core Data & History Group ───────────────────────────────────────────
    exportTableAsJson(): TableCatalog {
      const catalog = services.table.getCatalog();
      // Legacy contract: `{}` (never null) when no catalog is loaded, so
      // `Object.keys(await exportTableAsJson())` cannot throw for callers.
      return catalog ? deepCloneTableCatalog(catalog) : ({} as TableCatalog);
    },

    importTableAsJson: importTableAsJsonImpl,

    async restoreTableAsJson(jsonString: unknown): Promise<boolean> {
      return importTableAsJsonImpl(jsonString, { mode: 'restore', persist: false });
    },

    async triggerUpdate(targetSheetKeysOverride?: unknown): Promise<boolean> {
      if (isTriggerUpdateRunning) {
        return false;
      }
      if (!services.table.isSqlReadReady()) {
        return false;
      }
      const runner = services.table as unknown as Partial<FillBatchRunner>;
      if (typeof runner.runFillBatch !== 'function') {
        return true;
      }

      // Resolve the manual selection (explicit override > shared pending
      // overlay > persisted `sections.manualUpdate`) and restrict the fill
      // batch to those sheets. No selection means "fill all sheets".
      let targetSheetKeys: string[] | undefined;
      const catalogForTargets = services.table.getCatalog();
      const availableKeys = catalogForTargets
        ? new Set(getSortedSheets(catalogForTargets).map(entry => entry.sheetKey))
        : null;
      const filterToCatalog = (keys: readonly string[]): string[] =>
        availableKeys ? keys.filter(key => availableKeys.has(key)) : keys.slice();
      if (Array.isArray(targetSheetKeysOverride)) {
        const requested = filterToCatalog(
          targetSheetKeysOverride.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map(item => item.trim()),
        );
        if (requested.length > 0) {
          targetSheetKeys = requested;
        }
      } else {
        const selection = sharedState?.manualSelection ?? resolvePersistedManualSelection(services);
        if (selection.hasManualSelection && selection.selectedTables.length > 0) {
          const resolved = filterToCatalog(selection.selectedTables);
          if (resolved.length === 0) {
            return false;
          }
          targetSheetKeys = resolved;
        }
      }

      isTriggerUpdateRunning = true;
      try {
        // Fill-start is notified exactly once via the domain `onFillStart`
        // subscription in `subscribeToTableEvents` — do NOT call
        // `notifyTableFillStart()` here as well (that double-fired the
        // registered callbacks).
        const result = await runner.runFillBatch({
          mode: 'manual',
          ...(targetSheetKeys ? { targetSheetKeys } : {}),
        });
        if (!result.ok) {
          return false;
        }
        const catalog = services.table.getCatalog();
        const isolationKey = getActiveIsolationCode(services);
        if (catalog) {
          const targetBook = await resolveConfiguredInjectionTarget(services);
          if (targetBook) {
            await services.worldbook.syncCatalogToWorldbook(catalog, targetBook, { isolationKey });
          }
          const chatId = services.host.getChatId();
          if (
            chatId
            && (services.settings.getSnapshot().globalMeta.summaryVectorIndexModeGlobal || services.vector.getConfig().enabled)
          ) {
            await services.vector.syncChronicleIndex({
              chatId,
              isolationKey,
              catalog,
            });
          }
        }
        return true;
      } catch (error) {
        logPublicApiError('triggerUpdate', error);
        return false;
      } finally {
        isTriggerUpdateRunning = false;
      }
    },

    async exportTableSnapshotsAtMessages(messageIndices: unknown): Promise<PublicTableHistoryResult> {
      if (
        !Array.isArray(messageIndices) ||
        messageIndices.some(idx => typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0)
      ) {
        return {
          success: false,
          code: 'invalid_message_indices',
          error: 'messageIndices must be an array of non-negative safe integers.',
        };
      }

      const uniqueIndices: number[] = [];
      const seen = new Set<number>();
      for (const raw of messageIndices) {
        const idx = raw as number;
        if (!seen.has(idx)) {
          seen.add(idx);
          uniqueIndices.push(idx);
        }
      }
      if (uniqueIndices.length === 0) {
        return { success: true, snapshots: [] };
      }

      if (!services.host.isHostReady()) {
        return {
          success: false,
          code: 'host_unavailable',
          error: 'Host chat is not ready.',
        };
      }

      const chat = services.host.getChat();
      if (uniqueIndices.some(idx => idx >= chat.length)) {
        return {
          success: false,
          code: 'invalid_message_indices',
          error: 'One or more message indices exceed the current chat length.',
        };
      }

      const chatId = services.host.getChatId();
      const isolationKey = getActiveIsolationCode(services);
      const startEpoch = services.epochGuard.current();

      try {
        const snapshots: Array<{ readonly messageIndex: number; readonly data: TableCatalog }> = [];
        for (const messageIndex of uniqueIndices) {
          const replay = await services.persistence.loadSlot(chat, isolationKey, messageIndex);
          if (
            services.host.getChatId() !== chatId ||
            services.epochGuard.current() !== startEpoch
          ) {
            return {
              success: false,
              code: 'context_changed',
              error: 'Chat or session changed while exporting table snapshots.',
            };
          }
          if (!replay.found || replay.catalog === null) {
            return {
              success: false,
              code: 'replay_failed',
              error: `No table state found at message index ${messageIndex}.`,
            };
          }
          snapshots.push({
            messageIndex,
            data: deepCloneTableCatalog(replay.catalog),
          });
        }
        return { success: true, snapshots };
      } catch (error) {
        return {
          success: false,
          code: 'replay_failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    // ── Table CRUD Group (1-based rowIndex, st-acu-visualizer compatible) ───
    async updateCell(
      tableNameOrOptions: unknown,
      rowIndex?: unknown,
      colIdentifier?: unknown,
      value?: unknown,
    ): Promise<boolean> {
      try {
        const opts = isPlainRecord(tableNameOrOptions) ? tableNameOrOptions : null;
        const tableName = String(
          opts
            ? (opts['tableName'] ?? opts['table'] ?? opts['sheetName'] ?? opts['name'] ?? '')
            : (tableNameOrOptions ?? ''),
        ).trim();
        const normRowIndex = parseRowIndexArg(
          opts ? (opts['rowIndex'] ?? opts['row'] ?? opts['index']) : rowIndex,
        );
        const rawCol = opts
          ? (opts['colIdentifier'] ?? opts['column'] ?? opts['colName'] ?? opts['colIndex'] ?? opts['columnIndex'])
          : colIdentifier;
        const nextVal = opts ? opts['value'] : value;

        if (!tableName || normRowIndex === null || normRowIndex < 1) return false;
        if (rawCol === undefined || rawCol === null || rawCol === '') return false;

        const catalog = services.table.getCatalog();
        const target = resolveSheetTarget(catalog, tableName);
        if (!target) return false;

        const { sheetKey, sheet } = target;
        if (normRowIndex >= sheet.content.length) return false;

        const colEntry = resolveColumnEntry(
          sheet,
          typeof rawCol === 'number' ? rawCol : String(rawCol),
        );
        if (!colEntry || colEntry.isRowId || colEntry.headerIndex === 0) return false;

        const lockViolation = checkCrudLockViolation(
          sheetKey,
          sheet,
          normRowIndex,
          [colEntry.displayName],
          'update',
        );
        if (lockViolation) return false;

        const currentRow = sheet.content[normRowIndex];
        if (!Array.isArray(currentRow)) return false;
        const rowId = normalizeRowIdText(currentRow[0]);
        if (!rowId) return false;

        const headers = sheet.content[0] ?? ['row_id'];
        const updatedRow = currentRow.slice();
        while (updatedRow.length < headers.length) {
          updatedRow.push(null);
        }
        updatedRow[colEntry.headerIndex] = toTableCellValue(nextVal);

        const skipNotify = isSkipNotifyOption(opts);
        const skipChatSave = isSkipChatSaveOption(opts);
        if (skipChatSave) {
          if (!catalog) return false;
          const previousCatalog = deepCloneTableCatalog(catalog);
          const nextCatalog = catalog;
          const nextSheet = nextCatalog[sheetKey] as TableSheet | undefined;
          if (!nextSheet) return false;
          nextSheet.content[normRowIndex] = updatedRow;
          const applied = await applyRuntimeOnlyCatalog(nextCatalog, previousCatalog);
          if (!applied) return false;
          if (!skipNotify) notifyTableUpdate(false);
          return true;
        }
        await withOptionalSuppressNotify(skipNotify, () => services.table.updateRow(sheetKey, rowId, updatedRow));
        return true;
      } catch (error) {
        logPublicApiError('updateCell', error);
        return false;
      }
    },

    async updateRow(
      tableNameOrOptions: unknown,
      rowIndex?: unknown,
      data?: unknown,
    ): Promise<boolean> {
      try {
        const opts = isPlainRecord(tableNameOrOptions) ? tableNameOrOptions : null;
        const tableName = String(
          opts
            ? (opts['tableName'] ?? opts['table'] ?? opts['sheetName'] ?? opts['name'] ?? '')
            : (tableNameOrOptions ?? ''),
        ).trim();
        const normRowIndex = parseRowIndexArg(
          opts ? (opts['rowIndex'] ?? opts['row'] ?? opts['index']) : rowIndex,
        );
        const rawData = opts ? (opts['data'] ?? opts['values'] ?? opts['rowData']) : data;

        if (!tableName || normRowIndex === null || normRowIndex < 1) return false;
        if (!isPlainRecord(rawData) && !Array.isArray(rawData)) return false;

        const catalog = services.table.getCatalog();
        const target = resolveSheetTarget(catalog, tableName);
        if (!target) return false;

        const { sheetKey, sheet } = target;
        if (normRowIndex >= sheet.content.length) return false;

        const currentRow = sheet.content[normRowIndex];
        if (!Array.isArray(currentRow)) return false;
        const rowId = normalizeRowIdText(currentRow[0]);
        if (!rowId) return false;

        const headers = sheet.content[0] ?? ['row_id'];
        const updatedRow = currentRow.slice();
        while (updatedRow.length < headers.length) {
          updatedRow.push(null);
        }

        const touchedColNames: string[] = [];

        if (Array.isArray(rawData)) {
          for (let i = 1; i < Math.min(rawData.length, headers.length); i += 1) {
            if (rawData[i] !== undefined) {
              const colName = headers[i] !== null && headers[i] !== undefined ? String(headers[i]) : '';
              if (colName) touchedColNames.push(colName);
              updatedRow[i] = toTableCellValue(rawData[i]);
            }
          }
        } else {
          const cleanData = stripRowOptionKeys(rawData);
          for (const [colKey, val] of Object.entries(cleanData)) {
            const colEntry = resolveColumnEntry(sheet, colKey);
            if (!colEntry || colEntry.isRowId || colEntry.headerIndex === 0) {
              return false;
            }
            touchedColNames.push(colEntry.displayName);
            updatedRow[colEntry.headerIndex] = toTableCellValue(val);
          }
        }

        const lockViolation = checkCrudLockViolation(
          sheetKey,
          sheet,
          normRowIndex,
          touchedColNames,
          'update',
        );
        if (lockViolation) return false;

        const skipNotify = isSkipNotifyOption(opts) || isSkipNotifyOption(rawData);
        const skipChatSave = isSkipChatSaveOption(opts, rawData);
        if (skipChatSave) {
          if (!catalog) return false;
          const previousCatalog = deepCloneTableCatalog(catalog);
          const nextSheet = catalog[sheetKey] as TableSheet | undefined;
          if (!nextSheet) return false;
          nextSheet.content[normRowIndex] = updatedRow;
          const applied = await applyRuntimeOnlyCatalog(catalog, previousCatalog);
          if (!applied) return false;
          if (!skipNotify) notifyTableUpdate(false);
          return true;
        }
        await withOptionalSuppressNotify(skipNotify, () => services.table.updateRow(sheetKey, rowId, updatedRow));
        return true;
      } catch (error) {
        logPublicApiError('updateRow', error);
        return false;
      }
    },

    async insertRow(tableNameOrOptions: unknown, data?: unknown): Promise<number | false> {
      try {
        const opts = isPlainRecord(tableNameOrOptions) ? tableNameOrOptions : null;
        const tableName = String(
          opts
            ? (opts['tableName'] ?? opts['table'] ?? opts['sheetName'] ?? opts['name'] ?? '')
            : (tableNameOrOptions ?? ''),
        ).trim();
        const rawData = opts ? (opts['data'] ?? opts['values'] ?? opts['rowData']) : data;

        if (!tableName) return false;
        if (!isPlainRecord(rawData) && !Array.isArray(rawData)) return false;

        const catalog = services.table.getCatalog();
        const target = resolveSheetTarget(catalog, tableName);
        if (!target) return false;

        const { sheetKey, sheet } = target;
        const headers = sheet.content[0] ?? ['row_id'];
        const newRow: TableRow = buildEmptyRow(headers.length);

        if (Array.isArray(rawData)) {
          for (let i = 0; i < Math.min(rawData.length, headers.length); i += 1) {
            newRow[i] = toTableCellValue(rawData[i]);
          }
        } else {
          const cleanData = stripRowOptionKeys(rawData);
          for (const [colKey, val] of Object.entries(cleanData)) {
            const colEntry = resolveColumnEntry(sheet, colKey);
            if (!colEntry) return false;
            if (colEntry.isRowId || colEntry.headerIndex === 0) {
              // Allow caller to skip row_id or pass explicit row_id on insert
              if (val !== undefined && val !== null && String(val).trim() !== '') {
                newRow[0] = toTableCellValue(val);
              }
              continue;
            }
            newRow[colEntry.headerIndex] = toTableCellValue(val);
          }
        }

        const skipNotify = isSkipNotifyOption(opts) || isSkipNotifyOption(rawData);
        const skipChatSave = isSkipChatSaveOption(opts, rawData);
        // PR-34 (master): success returns the new 1-based data row index
        // (`content.length - 1` after append; old length before append).
        const newDataRowIndex = sheet.content.length;
        if (skipChatSave) {
          if (!catalog) return false;
          const previousCatalog = deepCloneTableCatalog(catalog);
          const nextSheet = catalog[sheetKey] as TableSheet | undefined;
          if (!nextSheet) return false;
          if (normalizeRowIdText(newRow[0]) === null) {
            newRow[0] = allocateNextRowIdForSheet(nextSheet);
          }
          while (newRow.length < headers.length) {
            newRow.push(null);
          }
          nextSheet.content.push(newRow.slice());
          const applied = await applyRuntimeOnlyCatalog(catalog, previousCatalog);
          if (!applied) return false;
          if (!skipNotify) notifyTableUpdate(false);
          return newDataRowIndex;
        }
        await withOptionalSuppressNotify(skipNotify, () => services.table.insertRow(sheetKey, newRow));
        return newDataRowIndex;
      } catch (error) {
        logPublicApiError('insertRow', error);
        return false;
      }
    },

    async deleteRow(tableNameOrOptions: unknown, rowIndex?: unknown): Promise<boolean> {
      try {
        const opts = isPlainRecord(tableNameOrOptions) ? tableNameOrOptions : null;
        const tableName = String(
          opts
            ? (opts['tableName'] ?? opts['table'] ?? opts['sheetName'] ?? opts['name'] ?? '')
            : (tableNameOrOptions ?? ''),
        ).trim();
        const normRowIndex = parseRowIndexArg(
          opts ? (opts['rowIndex'] ?? opts['row'] ?? opts['index']) : rowIndex,
        );

        if (!tableName || normRowIndex === null || normRowIndex < 1) return false;

        const catalog = services.table.getCatalog();
        const target = resolveSheetTarget(catalog, tableName);
        if (!target) return false;

        const { sheetKey, sheet } = target;
        if (normRowIndex >= sheet.content.length) return false;

        const lockViolation = checkCrudLockViolation(sheetKey, sheet, normRowIndex, null, 'delete');
        if (lockViolation) return false;

        const row = sheet.content[normRowIndex];
        const rowId = normalizeRowIdText(row?.[0]);
        if (!rowId) return false;

        const skipNotify = isSkipNotifyOption(opts);
        const skipChatSave = isSkipChatSaveOption(opts);
        if (skipChatSave) {
          if (!catalog) return false;
          const previousCatalog = deepCloneTableCatalog(catalog);
          const nextSheet = catalog[sheetKey] as TableSheet | undefined;
          if (!nextSheet) return false;
          nextSheet.content.splice(normRowIndex, 1);
          const applied = await applyRuntimeOnlyCatalog(catalog, previousCatalog);
          if (!applied) return false;
          if (!skipNotify) notifyTableUpdate(false);
          return true;
        }
        await withOptionalSuppressNotify(skipNotify, () => services.table.deleteRow(sheetKey, rowId));
        return true;
      } catch (error) {
        logPublicApiError('deleteRow', error);
        return false;
      }
    },

    // ── Table Lock Group (0-based data indices; backed by v2 identity locks) ─
    getTableLockState(sheetKey: unknown): PublicTableLockStateView | null {
      const key = typeof sheetKey === 'string' ? sheetKey.trim() : '';
      if (!key) return null;
      return resolveLockStateView(key);
    },

    setTableLockState(sheetKey: unknown, lockState?: unknown, options?: unknown): boolean {
      const key = typeof sheetKey === 'string' ? sheetKey.trim() : '';
      if (!key) return false;
      const merge = isPlainRecord(options) && options['merge'] === true;
      const raw = isPlainRecord(lockState) ? lockState : {};
      const sheet = getCurrentSheet(key);

      const base = merge
        ? cloneBucket(readBucketForSheet(key))
        : { rows: new Set<string>(), cols: new Set<string>(), cells: new Map<string, [string, string]>() };

      if (Array.isArray(raw['rows'])) {
        for (const item of raw['rows']) {
          const idx = Number(item);
          if (Number.isInteger(idx) && idx >= 0) {
            base.rows.add(rowIdAtDataIndex(sheet, idx) ?? buildSyntheticIndexKey(idx));
          }
        }
      }
      if (Array.isArray(raw['rowIds'])) {
        for (const item of raw['rowIds']) {
          const id = String(item ?? '').trim();
          if (id) base.rows.add(id);
        }
      }
      if (Array.isArray(raw['cols'])) {
        for (const item of raw['cols']) {
          const idx = Number(item);
          if (Number.isInteger(idx) && idx >= 0) {
            base.cols.add(colNameAtDataIndex(sheet, idx) ?? buildSyntheticColKey(idx));
          }
        }
      }
      if (Array.isArray(raw['colNames'])) {
        for (const item of raw['colNames']) {
          const name = String(item ?? '');
          if (name) base.cols.add(name);
        }
      }
      if (Array.isArray(raw['cells'])) {
        for (const item of raw['cells']) {
          if (typeof item === 'string') {
            const match = /^(\d+):(\d+)$/.exec(item.trim());
            if (match) {
              const rIdx = Number(match[1]);
              const cIdx = Number(match[2]);
              const rKey = rowIdAtDataIndex(sheet, rIdx) ?? buildSyntheticIndexKey(rIdx);
              const cKey = colNameAtDataIndex(sheet, cIdx) ?? buildSyntheticColKey(cIdx);
              base.cells.set(makeCellLockKey(rKey, cKey), [rKey, cKey]);
            }
          } else if (Array.isArray(item) && item.length >= 2) {
            const first = item[0];
            const second = item[1];
            if (typeof first === 'number' && typeof second === 'number' && Number.isInteger(first) && Number.isInteger(second)) {
              const rKey = rowIdAtDataIndex(sheet, first) ?? buildSyntheticIndexKey(first);
              const cKey = colNameAtDataIndex(sheet, second) ?? buildSyntheticColKey(second);
              base.cells.set(makeCellLockKey(rKey, cKey), [rKey, cKey]);
            } else if (typeof first === 'string' && typeof second === 'string' && first.trim() && second) {
              const rKey = first.trim();
              base.cells.set(makeCellLockKey(rKey, second), [rKey, second]);
            }
          }
        }
      }

      persistBucketForSheet(key, buildBucket(base));
      return true;
    },

    clearTableLocks(sheetKey: unknown): boolean {
      const key = typeof sheetKey === 'string' ? sheetKey.trim() : '';
      if (!key) return false;
      persistBucketForSheet(key, emptyLockBucket());
      return true;
    },

    lockTableRowById(sheetKey: unknown, rowId: unknown, locked?: unknown): boolean {
      const key = typeof sheetKey === 'string' ? sheetKey.trim() : '';
      const targetId = String(rowId ?? '').trim();
      if (!key || !targetId) return false;

      const sheet = getCurrentSheet(key);
      if (!sheet) return false;
      let exists = false;
      for (let r = 1; r < sheet.content.length; r += 1) {
        if (normalizeRowIdText(sheet.content[r]?.[0]) === targetId) {
          exists = true;
          break;
        }
      }
      if (!exists) return false;

      const shouldLock = locked === undefined ? true : toBooleanOption(locked);
      const state = cloneBucket(readBucketForSheet(key));
      if (shouldLock) {
        state.rows.add(targetId);
      } else {
        state.rows.delete(targetId);
      }
      persistBucketForSheet(key, buildBucket(state));
      return true;
    },

    lockTableRow(sheetKey: unknown, rowIndex: unknown, locked?: unknown): boolean {
      const key = typeof sheetKey === 'string' ? sheetKey.trim() : '';
      const idx = parseRowIndexArg(rowIndex);
      if (!key || idx === null || idx < 0) return false;
      const shouldLock = locked === undefined ? true : locked !== false;
      return setRowLockIdentity(key, idx, shouldLock ? 'add' : 'remove');
    },

    lockTableCol(sheetKey: unknown, colIndex: unknown, locked?: unknown): boolean {
      const key = typeof sheetKey === 'string' ? sheetKey.trim() : '';
      const idx = parseRowIndexArg(colIndex);
      if (!key || idx === null || idx < 0) return false;
      const shouldLock = locked === undefined ? true : locked !== false;
      return setColLockIdentity(key, idx, shouldLock ? 'add' : 'remove');
    },

    lockTableCell(sheetKey: unknown, rowIndex: unknown, colIndex: unknown, locked?: unknown): boolean {
      const key = typeof sheetKey === 'string' ? sheetKey.trim() : '';
      const rIdx = parseRowIndexArg(rowIndex);
      const cIdx = parseRowIndexArg(colIndex);
      if (!key || rIdx === null || rIdx < 0 || cIdx === null || cIdx < 0) return false;
      const shouldLock = locked === undefined ? true : locked !== false;
      return setCellLockIdentity(key, rIdx, cIdx, shouldLock ? 'add' : 'remove');
    },

    toggleTableRowLock(sheetKey: unknown, rowIndex: unknown): boolean {
      const key = typeof sheetKey === 'string' ? sheetKey.trim() : '';
      const idx = parseRowIndexArg(rowIndex);
      if (!key || idx === null || idx < 0) return false;
      return setRowLockIdentity(key, idx, 'toggle');
    },

    toggleTableColLock(sheetKey: unknown, colIndex: unknown): boolean {
      const key = typeof sheetKey === 'string' ? sheetKey.trim() : '';
      const idx = parseRowIndexArg(colIndex);
      if (!key || idx === null || idx < 0) return false;
      return setColLockIdentity(key, idx, 'toggle');
    },

    toggleTableCellLock(sheetKey: unknown, rowIndex: unknown, colIndex: unknown): boolean {
      const key = typeof sheetKey === 'string' ? sheetKey.trim() : '';
      const rIdx = parseRowIndexArg(rowIndex);
      const cIdx = parseRowIndexArg(colIndex);
      if (!key || rIdx === null || rIdx < 0 || cIdx === null || cIdx < 0) return false;
      return setCellLockIdentity(key, rIdx, cIdx, 'toggle');
    },

    getSpecialIndexLockEnabled(sheetKey: unknown): boolean | null {
      const key = typeof sheetKey === 'string' ? sheetKey.trim() : '';
      if (!key) return null;
      const scopeKey = currentLockScopeKey();
      const overlay = pendingSpecialLockOverlay.get(lockOverlayKey(scopeKey, key));
      if (overlay !== undefined) return overlay;
      const locks = services.settings.getActiveProfile().specialIndexLocks;
      const scopedEntry = locks[scopeKey];
      if (isPlainRecord(scopedEntry) && typeof scopedEntry[key] === 'boolean') {
        return scopedEntry[key] as boolean;
      }
      const flatEntry = locks[key];
      if (typeof flatEntry === 'boolean') {
        return flatEntry;
      }
      return true;
    },

    setSpecialIndexLockEnabled(sheetKey: unknown, enabled: unknown): boolean {
      const key = typeof sheetKey === 'string' ? sheetKey.trim() : '';
      if (!key) return false;
      const flag = Boolean(enabled);
      const scopeKey = currentLockScopeKey();
      const oKey = lockOverlayKey(scopeKey, key);
      const seq = ++overlaySpecialSeq;
      const isolationCode = services.settings.getActiveIsolationCode();
      pendingSpecialLockOverlay.set(oKey, flag);

      void services.settings
        .withWrite(draft => {
          const profile = draft.profiles[isolationCode];
          if (!profile) return;
          const existing = profile.specialIndexLocks[scopeKey];
          const scopeMap: Record<string, boolean> = isPlainRecord(existing)
            ? { ...(existing as Record<string, boolean>) }
            : {};
          scopeMap[key] = flag;
          profile.specialIndexLocks[scopeKey] = scopeMap;
          // Mirror the flat layer the visualizer reads/writes
          // (`specialIndexLocks[sheetKey]`); the domain resolver merges
          // flat-first with the scoped layer winning per sheet, and both
          // layers now carry the same value.
          profile.specialIndexLocks[key] = flag;
        })
        .then(res => {
          if (!res.ok) {
            logPublicApiError('setSpecialIndexLockEnabled', res.error ?? 'settings write failed');
          }
        })
        .catch(error => {
          logPublicApiError('setSpecialIndexLockEnabled', error);
        })
        .finally(() => {
          if (overlaySpecialSeq === seq) {
            pendingSpecialLockOverlay.delete(oKey);
          }
        });
      return true;
    },
  };

  return {
    methods,
    notifyTableUpdate,
    notifyTableFillStart,
    subscribeToTableEvents,
    runWithSuppressedTableUpdateNotify: <T>(fn: () => Promise<T>): Promise<T> =>
      withOptionalSuppressNotify(true, fn),
  };
}
