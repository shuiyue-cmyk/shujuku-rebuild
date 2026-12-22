import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import type { SqlValue } from '../../core/types/table';
import { UI_STATE_STORAGE_KEY, type PersistedDevOptionsSection } from '../../core/types/ui';
import {
  clearLogEntries,
  exportLogsText as formatLogsText,
  getLogEntries,
  isDebugEnabled,
  setWarnLogEnabled as applyWarnLogEnabledToLogger,
  startDebugCapture as startLoggerDebugCapture,
  stopDebugCapture as stopLoggerDebugCapture,
  subscribeLogClear,
  subscribeLogs,
  type LogEntry,
  type LogLevel,
} from '../../core/utils/logger';
import { getUiRuntimeBridge, type UiRuntimeBridge } from './runtime-bridge';
import { setBuildBadgeVisible } from '../bootstrap/build-badge';
import { downloadTextFile } from '../bootstrap/host-download';

export interface SqlConsoleOptions {
  strictDml?: boolean;
}

export type SqlConsoleResultKind = 'query' | 'mutation' | 'error';

export interface SqlConsoleResult {
  ok: boolean;
  kind: SqlConsoleResultKind;
  columns: string[];
  rows: SqlValue[][];
  rowCount: number;
  changes: number;
  errors: string[];
  truncated: boolean;
  durationMs: number;
  error: string | null;
}

export interface SqlConsoleHistoryEntry {
  id: string;
  sql: string;
  at: number;
  ok: boolean;
  kind: SqlConsoleResultKind;
  durationMs: number;
  rowCount: number;
  error: string | null;
}

export interface DevStoreBridge {
  executeSql?(sql: string, options?: SqlConsoleOptions): unknown;
  runSql?(sql: string, options?: SqlConsoleOptions): unknown;
  setBuildBadgeVisible?(visible: boolean): unknown;
  getRuntimeDiagnostics?(): unknown | Promise<unknown>;
  downloadText?(filename: string, text: string, type?: string): unknown;
}

const MAX_SQL_HISTORY = 100;
let boundBridge: DevStoreBridge | null = null;

export function bindDevBridge(bridge: DevStoreBridge | null): void {
  boundBridge = bridge;
}

function resolveBridge(): DevStoreBridge | null {
  if (boundBridge) return boundBridge;
  const runtime = getUiRuntimeBridge();
  return runtime ? adaptRuntimeBridge(runtime) : null;
}

function adaptRuntimeBridge(runtime: UiRuntimeBridge): DevStoreBridge {
  return {
    executeSql: async (sql, options) => {
      try {
        const result = await runtime.table.executeSql(sql, undefined, options);
        if (result.query) {
          return {
            ok: result.ok,
            columns: result.query.columns,
            values: result.query.values,
            rowCount: result.query.rowCount,
            error: result.error,
          };
        }
        if (result.mutation) {
          return {
            ok: result.ok && result.mutation.errors.length === 0,
            changes: result.mutation.changes,
            errors: result.mutation.errors,
            error: result.error,
          };
        }
        return { ok: result.ok, error: result.error };
      } catch (error) {
        return { ok: false, error: toMessage(error) };
      }
    },
    getRuntimeDiagnostics: () => ({
      hostReady: runtime.runtime.isHostReady(),
      chatScope: runtime.runtime.getChatScope(),
      featureGates: runtime.runtime.getFeatureGates(),
      updateStatus: runtime.table.getUpdateStatus(),
    }),
    setBuildBadgeVisible: (visible) => setBuildBadgeVisible(visible),
    downloadText: (filename, text, type) => downloadTextFile(filename, text, type),
  };
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}

// Mirrors ui-state storage semantics until the shared ui-state repository is wired:
// writes preserve unknown sections and memory becomes authoritative when storage fails.
let memoryUiState: Record<string, unknown> | null = null;
let storageUnavailable = false;

function getStorage(): Storage | null {
  if (storageUnavailable) return null;
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    storageUnavailable = true;
    return null;
  }
}

function readUiStateRoot(): Record<string, unknown> {
  const storage = getStorage();
  if (storage) {
    let raw: string | null = null;
    try {
      raw = storage.getItem(UI_STATE_STORAGE_KEY);
    } catch {
      storageUnavailable = true;
    }
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          memoryUiState = parsed as Record<string, unknown>;
          return memoryUiState;
        }
      } catch {
        // Corrupt payload: keep memory copy and let the next write rewrite the section.
      }
    } else if (memoryUiState) {
      return memoryUiState;
    }
  }
  return memoryUiState ?? {};
}

function readPersistedDevOptions(): PersistedDevOptionsSection {
  const raw = readUiStateRoot().devOptions;
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    developerOptionsEnabled: input.developerOptionsEnabled === true,
    plotAdvanced: input.plotAdvanced === true,
    warnLogEnabled: input.warnLogEnabled === true,
    apiReconfirm: input.apiReconfirm !== false,
  };
}

function writePersistedDevOptions(value: PersistedDevOptionsSection): void {
  const root = { ...readUiStateRoot(), devOptions: { ...value } };
  memoryUiState = root;
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(UI_STATE_STORAGE_KEY, JSON.stringify(root));
  } catch {
    storageUnavailable = true;
  }
}

function createEmptySqlResult(overrides: Partial<SqlConsoleResult> = {}): SqlConsoleResult {
  return {
    ok: false,
    kind: 'error',
    columns: [],
    rows: [],
    rowCount: 0,
    changes: 0,
    errors: [],
    truncated: false,
    durationMs: 0,
    error: null,
    ...overrides,
  };
}

function normalizeSqlResult(raw: unknown, durationMs: number): SqlConsoleResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const columns = Array.isArray(record.columns) ? record.columns.map(String) : [];
  const rawRows = Array.isArray(record.rows)
    ? record.rows
    : Array.isArray(record.values)
      ? record.values
      : null;
  const errors = Array.isArray(record.errors) ? record.errors.map(String).filter(Boolean) : [];
  const explicitError = typeof record.error === 'string' && record.error ? record.error : null;
  const ok = typeof record.ok === 'boolean' ? record.ok : !explicitError && errors.length === 0;

  if (rawRows) {
    const rows = rawRows.map((row) => (Array.isArray(row) ? (row as SqlValue[]) : [row as SqlValue]));
    return {
      ok,
      kind: 'query',
      columns,
      rows,
      rowCount: typeof record.rowCount === 'number' ? record.rowCount : rows.length,
      changes: 0,
      errors,
      truncated: record.truncated === true,
      durationMs,
      error: explicitError ?? (ok ? null : errors[0] ?? null),
    };
  }

  if (typeof record.changes === 'number' || Array.isArray(record.errors)) {
    const failed = errors.length > 0 || Boolean(explicitError);
    return {
      ok: ok && !failed,
      kind: failed ? 'error' : 'mutation',
      columns: [],
      rows: [],
      rowCount: typeof record.changes === 'number' ? record.changes : 0,
      changes: typeof record.changes === 'number' ? record.changes : 0,
      errors,
      truncated: false,
      durationMs,
      error: explicitError ?? (errors[0] ?? null),
    };
  }

  return {
    ok,
    kind: ok ? 'query' : 'error',
    columns,
    rows: [],
    rowCount: typeof record.rowCount === 'number' ? record.rowCount : 0,
    changes: typeof record.changes === 'number' ? record.changes : 0,
    errors,
    truncated: false,
    durationMs,
    error: explicitError,
  };
}

export const useDevStore = defineStore('ub-dev', () => {
  const persisted = readPersistedDevOptions();
  const developerOptionsEnabled = ref(persisted.developerOptionsEnabled);
  const plotAdvanced = ref(persisted.plotAdvanced);
  const warnLogEnabled = ref(persisted.warnLogEnabled);
  const apiReconfirm = ref(persisted.apiReconfirm);
  applyWarnLogEnabledToLogger(persisted.warnLogEnabled);

  const debugMode = ref(isDebugEnabled());
  const debugCaptureActive = ref(false);
  const buildBadgeVisible = ref(true);

  const logs = ref<LogEntry[]>(getLogEntries());
  const logLevelFilter = ref<LogLevel | 'all'>('all');
  const logSearch = ref('');
  const logSubscribed = ref(false);

  const sqlDraft = ref('');
  const sqlHistory = ref<SqlConsoleHistoryEntry[]>([]);
  const sqlLastResult = ref<SqlConsoleResult | null>(null);
  const sqlRunning = ref(false);
  const sqlError = ref<string | null>(null);

  const diagnosticsExporting = ref(false);
  const lastDiagnosticsExport = ref<string | null>(null);

  let unsubscribeLogs: (() => void) | null = null;
  let unsubscribeLogClear: (() => void) | null = null;
  let sqlSequence = 0;

  const filteredLogs = computed(() => {
    const level = logLevelFilter.value;
    const query = logSearch.value.trim().toLowerCase();
    return logs.value.filter((entry) => {
      if (level !== 'all' && entry.level !== level) return false;
      if (!query) return true;
      return entry.message.toLowerCase().includes(query) || entry.tag.toLowerCase().includes(query);
    });
  });
  const logCounts = computed<Partial<Record<LogLevel, number>>>(() => {
    const counts: Partial<Record<LogLevel, number>> = {};
    for (const entry of logs.value) counts[entry.level] = (counts[entry.level] ?? 0) + 1;
    return counts;
  });
  const logCount = computed(() => logs.value.length);
  const filteredLogCount = computed(() => filteredLogs.value.length);

  function persistDevOptions(): void {
    writePersistedDevOptions({
      developerOptionsEnabled: developerOptionsEnabled.value,
      plotAdvanced: plotAdvanced.value,
      warnLogEnabled: warnLogEnabled.value,
      apiReconfirm: apiReconfirm.value,
    });
  }

  function setDeveloperOptionsEnabled(enabled: boolean): void {
    developerOptionsEnabled.value = enabled === true;
    persistDevOptions();
  }

  function setPlotAdvanced(enabled: boolean): void {
    plotAdvanced.value = enabled === true;
    persistDevOptions();
  }

  function setWarnLogEnabled(enabled: boolean): void {
    warnLogEnabled.value = enabled === true;
    applyWarnLogEnabledToLogger(warnLogEnabled.value);
    persistDevOptions();
  }

  function setApiReconfirm(enabled: boolean): void {
    apiReconfirm.value = enabled === true;
    persistDevOptions();
  }

  function refresh(): void {
    const next = readPersistedDevOptions();
    developerOptionsEnabled.value = next.developerOptionsEnabled;
    plotAdvanced.value = next.plotAdvanced;
    warnLogEnabled.value = next.warnLogEnabled;
    apiReconfirm.value = next.apiReconfirm;
    applyWarnLogEnabledToLogger(next.warnLogEnabled);
    debugMode.value = isDebugEnabled();
    refreshLogs();
  }

  function setBuildBadgeVisible(visible: boolean): void {
    buildBadgeVisible.value = visible === true;
    try {
      void resolveBridge()?.setBuildBadgeVisible?.(buildBadgeVisible.value);
    } catch {
      // Build badge toggling is presentation-only; failures must not break the dev page.
    }
  }

  function toggleBuildBadge(): void {
    setBuildBadgeVisible(!buildBadgeVisible.value);
  }

  function setDebugMode(enabled: boolean): void {
    if (enabled === true) {
      startLoggerDebugCapture();
      debugCaptureActive.value = true;
      debugMode.value = true;
    } else {
      stopLoggerDebugCapture();
      debugCaptureActive.value = false;
      debugMode.value = isDebugEnabled();
    }
    refreshLogs();
  }

  function startDebugCapture(): void {
    startLoggerDebugCapture();
    debugCaptureActive.value = true;
    debugMode.value = true;
  }

  function stopDebugCapture(): void {
    stopLoggerDebugCapture();
    debugCaptureActive.value = false;
    debugMode.value = isDebugEnabled();
  }

  function refreshLogs(): void {
    logs.value = getLogEntries();
  }

  function connectLogSubscription(): void {
    if (unsubscribeLogs) return;
    unsubscribeLogs = subscribeLogs((entry) => {
      logs.value.push(entry);
    });
    unsubscribeLogClear = subscribeLogClear(() => {
      logs.value = [];
    });
    logSubscribed.value = true;
  }

  function disconnectLogSubscription(): void {
    unsubscribeLogs?.();
    unsubscribeLogClear?.();
    unsubscribeLogs = null;
    unsubscribeLogClear = null;
    logSubscribed.value = false;
  }

  function setLogLevelFilter(level: LogLevel | 'all'): void {
    logLevelFilter.value = level;
  }

  function setLogSearch(query: string): void {
    logSearch.value = String(query ?? '');
  }

  function getLogsText(filtered = false): string {
    return formatLogsText(filtered ? filteredLogs.value : logs.value);
  }

  function exportLogs(filtered = false): string {
    return getLogsText(filtered);
  }

  async function copyLogs(filtered = true): Promise<boolean> {
    const text = getLogsText(filtered);
    try {
      const navigatorLike = (globalThis as unknown as { navigator?: { clipboard?: { writeText(text: string): Promise<void> } } }).navigator;
      if (!navigatorLike?.clipboard?.writeText) return false;
      await navigatorLike.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  function clearLogs(): void {
    clearLogEntries('dev-store');
    logs.value = [];
  }

  function setSqlDraft(sql: string): void {
    sqlDraft.value = String(sql ?? '');
  }

  function recordSqlHistory(sql: string, result: SqlConsoleResult): void {
    sqlSequence += 1;
    const entry: SqlConsoleHistoryEntry = {
      id: `sql-${Date.now().toString(36)}-${sqlSequence}`,
      sql,
      at: Date.now(),
      ok: result.ok,
      kind: result.kind,
      durationMs: result.durationMs,
      rowCount: result.rowCount,
      error: result.error,
    };
    sqlHistory.value = [entry, ...sqlHistory.value].slice(0, MAX_SQL_HISTORY);
  }

  async function runSql(sqlArg?: string, options?: SqlConsoleOptions): Promise<SqlConsoleResult> {
    if (sqlRunning.value) return createEmptySqlResult({ error: '已有 SQL 正在执行，请稍候。' });
    const sql = String(sqlArg ?? sqlDraft.value).trim();
    if (!sql) {
      const result = createEmptySqlResult({ error: '请输入 SQL 语句。' });
      sqlLastResult.value = result;
      sqlError.value = result.error;
      return result;
    }
    const bridge = resolveBridge();
    if (!bridge || (!bridge.executeSql && !bridge.runSql)) {
      const result = createEmptySqlResult({ error: 'SQL 执行服务尚未接入。' });
      sqlLastResult.value = result;
      sqlError.value = result.error;
      return result;
    }
    sqlRunning.value = true;
    sqlError.value = null;
    const startedAt = Date.now();
    try {
      let raw: unknown;
      if (bridge.executeSql) raw = await bridge.executeSql(sql, options);
      else raw = await bridge.runSql?.(sql, options);
      const durationMs = Date.now() - startedAt;
      const result = normalizeSqlResult(raw, durationMs) ?? createEmptySqlResult({
        durationMs,
        error: '无法识别的 SQL 执行结果。',
      });
      sqlLastResult.value = result;
      sqlError.value = result.error;
      recordSqlHistory(sql, result);
      return result;
    } catch (error) {
      const result = createEmptySqlResult({
        durationMs: Date.now() - startedAt,
        error: toMessage(error),
      });
      sqlLastResult.value = result;
      sqlError.value = result.error;
      recordSqlHistory(sql, result);
      return result;
    } finally {
      sqlRunning.value = false;
    }
  }

  function useSqlHistoryEntry(id: string): boolean {
    const entry = sqlHistory.value.find((item) => item.id === id);
    if (!entry) return false;
    sqlDraft.value = entry.sql;
    return true;
  }

  function clearSqlHistory(): void {
    sqlHistory.value = [];
  }

  function clearSqlResult(): void {
    sqlLastResult.value = null;
    sqlError.value = null;
  }

  function buildLocalDiagnostics(): Record<string, unknown> {
    const globals = globalThis as unknown as Record<string, unknown>;
    return {
      exportedAt: new Date().toISOString(),
      app: 'UnbirthDB',
      buildVersion: globals.__ACU_BUILD_VERSION__ ?? 'dev',
      buildStamp: globals.__ACU_BUILD_STAMP__ ?? 'dev',
      devOptions: {
        developerOptionsEnabled: developerOptionsEnabled.value,
        plotAdvanced: plotAdvanced.value,
        warnLogEnabled: warnLogEnabled.value,
        apiReconfirm: apiReconfirm.value,
      },
      debug: { debugMode: debugMode.value, debugCaptureActive: debugCaptureActive.value },
      logs: {
        total: logs.value.length,
        counts: logCounts.value,
        recent: logs.value.slice(-500),
      },
      sql: {
        history: sqlHistory.value.slice(0, 50),
        lastResult: sqlLastResult.value,
      },
    };
  }

  async function exportDiagnostics(): Promise<string> {
    if (diagnosticsExporting.value) return lastDiagnosticsExport.value ?? '';
    diagnosticsExporting.value = true;
    try {
      const bridge = resolveBridge();
      let runtime: unknown = null;
      if (bridge?.getRuntimeDiagnostics) {
        try {
          runtime = (await bridge.getRuntimeDiagnostics()) ?? null;
        } catch (error) {
          runtime = { error: toMessage(error) };
        }
      }
      const text = JSON.stringify({ ...buildLocalDiagnostics(), runtime }, null, 2);
      lastDiagnosticsExport.value = text;
      const filename = `unbirthdb-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      try {
        await bridge?.downloadText?.(filename, text, 'application/json');
      } catch {
        // Download is a host-side convenience; the returned text remains available for copy/fallback.
      }
      return text;
    } finally {
      diagnosticsExporting.value = false;
    }
  }

  return {
    developerOptionsEnabled,
    plotAdvanced,
    warnLogEnabled,
    apiReconfirm,
    debugMode,
    debugCaptureActive,
    buildBadgeVisible,
    logs,
    logLevelFilter,
    logSearch,
    logSubscribed,
    filteredLogs,
    logCounts,
    logCount,
    filteredLogCount,
    sqlDraft,
    sqlHistory,
    sqlLastResult,
    sqlRunning,
    sqlError,
    diagnosticsExporting,
    lastDiagnosticsExport,
    persistDevOptions,
    setDeveloperOptionsEnabled,
    setPlotAdvanced,
    setWarnLogEnabled,
    setApiReconfirm,
    refresh,
    setBuildBadgeVisible,
    toggleBuildBadge,
    setDebugMode,
    startDebugCapture,
    stopDebugCapture,
    refreshLogs,
    connectLogSubscription,
    disconnectLogSubscription,
    setLogLevelFilter,
    setLogSearch,
    getLogsText,
    exportLogs,
    copyLogs,
    clearLogs,
    setSqlDraft,
    runSql,
    useSqlHistoryEntry,
    clearSqlHistory,
    clearSqlResult,
    buildLocalDiagnostics,
    exportDiagnostics,
  };
});
