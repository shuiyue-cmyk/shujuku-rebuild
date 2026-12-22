/**
 * Reactive table view: current chat database snapshot, derived sheet list,
 * update progress/status, manual & batch update triggers, cell/row CRUD and
 * SQL execution. All persistence and orchestration happen behind the runtime
 * bridge; the store re-reads the database after every successful mutation.
 */

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type {
  TableCellValue,
  TableDatabase,
  TableRow,
  TableSheetEntry,
  TableSqlBindValue,
  TableUpdateFailure,
  TableUpdateResult,
} from '../../core/types';
import { getTableSheets } from '../../core/types/table';
import {
  getUiRuntimeBridge,
  type BatchTableUpdateOptions,
  type ManualTableUpdateOptions,
  type TableCrudResult,
  type TableSqlExecutionResult,
  type TableUpdateProgressSnapshot,
  type UiRuntimeBridge,
} from './runtime-bridge';

const IDLE_PROGRESS: TableUpdateProgressSnapshot = {
  running: false,
  action: '',
  message: '',
  progress: null,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cloneDatabase(database: TableDatabase): TableDatabase {
  return JSON.parse(JSON.stringify(database)) as TableDatabase;
}

/** User-defined guard: boolean-discriminant narrowing is unavailable with `strict: false`. */
function isUpdateFailure(result: TableUpdateResult): result is TableUpdateFailure {
  return result.ok === false;
}

export const useTableStore = defineStore('ub-table', () => {
  const database = ref<TableDatabase | null>(null);
  const selectedSheetKey = ref<string | null>(null);
  const isUpdating = ref(false);
  const updateProgress = ref<TableUpdateProgressSnapshot>({ ...IDLE_PROGRESS });
  const isLoading = ref(false);
  const lastError = ref<string | null>(null);
  const lastUpdateResult = ref<TableUpdateResult | null>(null);

  const sheets = computed<TableSheetEntry[]>(() => getTableSheets(database.value));
  const selectedSheet = computed<TableSheetEntry | null>(
    () => sheets.value.find((entry) => entry.sheetKey === selectedSheetKey.value) ?? null,
  );
  const sheetCount = computed(() => sheets.value.length);

  let unsubscribeProgress: (() => void) | null = null;

  function bindProgress(): void {
    if (unsubscribeProgress) return;
    const bridge = getUiRuntimeBridge();
    if (!bridge) return;
    unsubscribeProgress = bridge.table.subscribeUpdateProgress((snapshot) => {
      updateProgress.value = snapshot;
      isUpdating.value = snapshot.running;
    });
  }

  function applyDatabase(next: TableDatabase | null): void {
    database.value = next;
    const keys = sheets.value.map((entry) => entry.sheetKey);
    if (!selectedSheetKey.value || !keys.includes(selectedSheetKey.value)) {
      selectedSheetKey.value = keys[0] ?? null;
    }
  }

  function selectSheet(sheetKey: string | null): void {
    if (sheetKey === null) {
      selectedSheetKey.value = null;
      return;
    }
    if (sheets.value.some((entry) => entry.sheetKey === sheetKey)) {
      selectedSheetKey.value = sheetKey;
    }
  }

  async function refresh(): Promise<void> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return;
    isLoading.value = true;
    try {
      bindProgress();
      const current = await bridge.table.getCurrentDatabase();
      applyDatabase(current ? cloneDatabase(current) : null);
      const status = bridge.table.getUpdateStatus();
      updateProgress.value = status;
      isUpdating.value = status.running;
      lastError.value = null;
    } catch (error) {
      lastError.value = errorMessage(error);
    } finally {
      isLoading.value = false;
    }
  }

  async function runTableUpdate(
    action: string,
    runner: (bridge: UiRuntimeBridge) => Promise<TableUpdateResult>,
  ): Promise<TableUpdateResult | null> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) {
      lastError.value = '运行环境尚未就绪。';
      return null;
    }
    if (isUpdating.value) return lastUpdateResult.value;
    bindProgress();
    isUpdating.value = true;
    updateProgress.value = { running: true, action, message: '', progress: null };
    lastError.value = null;
    try {
      const result = await runner(bridge);
      const failureMessage = isUpdateFailure(result) ? (result.error || '表格更新失败。') : null;
      lastUpdateResult.value = result;
      await refresh();
      if (failureMessage) lastError.value = failureMessage;
      return result;
    } catch (error) {
      lastError.value = errorMessage(error);
      return null;
    } finally {
      isUpdating.value = false;
      updateProgress.value = { ...updateProgress.value, running: false };
    }
  }

  function triggerManualUpdate(options?: ManualTableUpdateOptions): Promise<TableUpdateResult | null> {
    return runTableUpdate('manual', (bridge) => bridge.table.runManualTableUpdate(options));
  }

  function triggerBatchUpdate(options?: BatchTableUpdateOptions): Promise<TableUpdateResult | null> {
    return runTableUpdate('batch', (bridge) => bridge.table.runBatchTableUpdate(options));
  }

  async function stopUpdate(): Promise<void> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) return;
    try {
      await bridge.table.stopTableUpdate();
    } catch (error) {
      lastError.value = errorMessage(error);
    } finally {
      isUpdating.value = false;
      updateProgress.value = { ...updateProgress.value, running: false, message: '已请求停止更新' };
    }
  }

  async function runCrud(
    mutate: (bridge: UiRuntimeBridge) => Promise<TableCrudResult>,
  ): Promise<TableCrudResult> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) {
      const message = '运行环境尚未就绪。';
      lastError.value = message;
      return { ok: false, error: message };
    }
    try {
      const result = await mutate(bridge);
      if (!result.ok) {
        lastError.value = result.error || '表格写入失败。';
        return result;
      }
      await refresh();
      if (result.warnings?.length) lastError.value = result.warnings.join('；');
      return result;
    } catch (error) {
      const message = errorMessage(error);
      lastError.value = message;
      return { ok: false, error: message };
    }
  }

  function updateCell(
    sheetKey: string,
    rowId: string,
    columnKey: string,
    value: TableCellValue,
  ): Promise<TableCrudResult> {
    return runCrud((bridge) => bridge.table.updateTableCell(sheetKey, rowId, columnKey, value));
  }

  function addRow(sheetKey: string, cells?: TableRow): Promise<TableCrudResult> {
    return runCrud((bridge) => bridge.table.addTableRow(sheetKey, cells));
  }

  function deleteRow(sheetKey: string, rowId: string): Promise<TableCrudResult> {
    return runCrud((bridge) => bridge.table.deleteTableRow(sheetKey, rowId));
  }

  async function runSql(
    sql: string,
    params?: readonly TableSqlBindValue[],
  ): Promise<TableSqlExecutionResult> {
    const bridge = getUiRuntimeBridge();
    if (!bridge) {
      const error = '运行环境尚未就绪。';
      lastError.value = error;
      return { ok: false, kind: 'query', error };
    }
    try {
      const result = await bridge.table.executeSql(sql, params);
      if (!result.ok) {
        lastError.value = result.error || 'SQL 执行失败。';
        return result;
      }
      if (result.kind === 'mutation') await refresh();
      else lastError.value = null;
      return result;
    } catch (error) {
      const message = errorMessage(error);
      lastError.value = message;
      return { ok: false, kind: 'query', error: message };
    }
  }

  return {
    database,
    selectedSheetKey,
    isUpdating,
    updateProgress,
    isLoading,
    lastError,
    lastUpdateResult,
    sheets,
    selectedSheet,
    sheetCount,
    selectSheet,
    refresh,
    triggerManualUpdate,
    triggerBatchUpdate,
    stopUpdate,
    updateCell,
    addRow,
    deleteRow,
    runSql,
  };
});
