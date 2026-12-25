/**
 * useSqlConsole — SQL console backed strictly by vnext `ITableDomain`.
 */
import { computed, ref, shallowRef } from 'vue';
import type { SqlCellValue } from '../../core/contracts';
import { isReadOnlySqlStatement } from '../../core/sql-normalizer';
import { getUiBridge, getUiLogger } from '../../ui-bridge/runtime-context';
import { useToastStore } from '../stores/toast-store';

export type SqlConsoleMessageKind = 'info' | 'success' | 'warning' | 'error';
export type SqlResultKind = 'idle' | 'query' | 'mutation' | 'error';

export interface SqlConsoleMessage {
  kind: SqlConsoleMessageKind;
  text: string;
  at: number;
}

export interface SqlHistoryItem {
  sql: string;
  timestamp: number;
  success: boolean;
  chatIdentity: string;
  isolationKey: string;
}

export interface SqlResultState {
  kind: SqlResultKind;
  columns: string[];
  values: SqlCellValue[][];
  rowCount: number;
  changes: number;
  elapsedMs: string;
  error: string;
}

export const SQL_CONSOLE_MAX_HISTORY = 50;

const sqlHistory = ref<SqlHistoryItem[]>([]);

type SqlConsoleContext = { chatIdentity: string; isolationKey: string; key: string };

function currentSqlConsoleContext(): SqlConsoleContext {
  const bridge = getUiBridge();
  const chatIdentity = String(bridge?.runtime.services.host.getChatId() ?? '');
  const isolationKey = String(bridge?.runtime.services.settings.getActiveIsolationCode() ?? '');
  return { chatIdentity, isolationKey, key: `${chatIdentity}::${isolationKey}` };
}

export function isSqlConsoleQuery(sql: string): boolean {
  return isReadOnlySqlStatement(sql);
}

function emptyResult(): SqlResultState {
  return {
    kind: 'idle',
    columns: [],
    values: [],
    rowCount: 0,
    changes: 0,
    elapsedMs: '',
    error: '',
  };
}

function addHistory(sql: string, success: boolean, context = currentSqlConsoleContext()): void {
  sqlHistory.value = [
    { sql, timestamp: Date.now(), success, chatIdentity: context.chatIdentity, isolationKey: context.isolationKey },
    ...sqlHistory.value,
  ].slice(0, SQL_CONSOLE_MAX_HISTORY);
}

export function __resetSqlConsoleHistoryForTests(): void {
  sqlHistory.value = [];
}

export function useSqlConsole() {
  const toast = useToastStore();
  const logger = getUiLogger();
  const sqlText = ref('');
  const busyAction = ref('');
  const isSqliteAvailable = ref(false);
  const result = shallowRef<SqlResultState>(emptyResult());

  const history = computed(() => {
    const context = currentSqlConsoleContext();
    return sqlHistory.value.filter(
      item => item.chatIdentity === context.chatIdentity && item.isolationKey === context.isolationKey,
    );
  });
  const hasSqlText = computed(() => sqlText.value.trim().length > 0);
  const statusLabel = computed(() => {
    if (busyAction.value === 'execute') return '执行中...';
    if (result.value.kind === 'query') return `${result.value.rowCount} 行 · ${result.value.elapsedMs}ms`;
    if (result.value.kind === 'mutation') return `${result.value.changes} 行受影响 · ${result.value.elapsedMs}ms`;
    if (result.value.kind === 'error') return `失败 · ${result.value.elapsedMs}ms`;
    return '等待执行';
  });
  const statusKind = computed<SqlConsoleMessageKind>(() => {
    if (result.value.kind === 'error') return 'error';
    if (result.value.kind === 'query' || result.value.kind === 'mutation') return 'success';
    return isSqliteAvailable.value ? 'info' : 'warning';
  });

  function clearResult(): void {
    result.value = emptyResult();
  }

  function clearHistory(): void {
    sqlHistory.value = [];
  }

  function refresh(): void {
    const bridge = getUiBridge();
    isSqliteAvailable.value = Boolean(bridge && bridge.runtime.services.table.isSqlReadReady());
  }

  function setSql(sql: string): void {
    sqlText.value = sql;
  }

  function clearSql(): void {
    sqlText.value = '';
  }

  function showTables(): void {
    setSql("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_acu_%' AND name NOT LIKE '_udb_%' ORDER BY name;");
    void executeCurrent();
  }

  function showSchema(): void {
    setSql("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_acu_%' AND name NOT LIKE '_udb_%' ORDER BY name;");
    void executeCurrent();
  }

  function useHistoryItem(item: SqlHistoryItem): void {
    const context = currentSqlConsoleContext();
    if (item.chatIdentity !== context.chatIdentity || item.isolationKey !== context.isolationKey) {
      toast.warning('该 SQL 历史属于其他聊天，已拒绝填入当前上下文。');
      return;
    }
    sqlText.value = item.sql;
    toast.info('已把历史 SQL 填入编辑器。');
  }

  async function executeCurrent(): Promise<void> {
    if (busyAction.value) return;
    const sql = sqlText.value.trim();
    if (!sql) {
      toast.warning('SQL 语句不能为空。');
      return;
    }

    const bridge = getUiBridge();
    refresh();
    if (!bridge || !isSqliteAvailable.value) {
      result.value = { ...emptyResult(), kind: 'error', error: 'SQL 控制台仅在 SQLite 模式下可用。' };
      toast.error('SQL 控制台仅在 SQLite 模式下可用。');
      return;
    }

    const executionContext = currentSqlConsoleContext();
    busyAction.value = 'execute';
    const startTime = performance.now();

    try {
      if (isSqlConsoleQuery(sql)) {
        const queryResult = bridge.runtime.services.table.queryReadOnly(sql);
        const elapsedMs = (performance.now() - startTime).toFixed(1);
        result.value = {
          ...emptyResult(),
          kind: 'query',
          columns: queryResult.columns.slice(),
          values: queryResult.values.map(row => row.slice()),
          rowCount: queryResult.values.length,
          elapsedMs,
        };
        addHistory(sql, true, executionContext);
        toast.success(queryResult.values.length === 0 ? '查询成功，没有返回行。' : `查询成功，返回 ${queryResult.values.length} 行。`);
        logger.debug(`[UDB-V3 SQL Console] query ok: ${queryResult.values.length} rows, ${elapsedMs}ms`);
        return;
      }

      const applyResult = await bridge.runtime.services.table.executeRawSql(sql, {
        source: 'raw_sql',
        enforceLocks: false,
      });
      if (currentSqlConsoleContext().key !== executionContext.key) {
        const error = applyResult.ok
          ? `聊天已切换；这条 SQL 已在原聊天提交（${applyResult.totalChanges} 行受影响），请勿在原聊天重复执行。`
          : '聊天已切换，旧 SQL 未执行。';
        result.value = { ...emptyResult(), kind: 'error', error };
        if (applyResult.ok) addHistory(sql, true, executionContext);
        toast.error(error);
        return;
      }

      const elapsedMs = (performance.now() - startTime).toFixed(1);
      if (!applyResult.ok) {
        const error = applyResult.error || '执行失败';
        result.value = { ...emptyResult(), kind: 'error', elapsedMs, error };
        addHistory(sql, false, executionContext);
        toast.error('执行失败，请检查结果区中的错误信息。');
        return;
      }

      result.value = {
        ...emptyResult(),
        kind: 'mutation',
        changes: applyResult.totalChanges,
        elapsedMs,
      };
      addHistory(sql, true, executionContext);
      toast.success(`执行成功，${applyResult.totalChanges} 行受影响。`);
      logger.debug(`[UDB-V3 SQL Console] mutation ok: ${applyResult.totalChanges} changes, ${elapsedMs}ms`);
    } catch (e: unknown) {
      const elapsedMs = (performance.now() - startTime).toFixed(1);
      const error = e instanceof Error ? e.message : String(e);
      result.value = { ...emptyResult(), kind: 'error', elapsedMs, error };
      addHistory(sql, false, executionContext);
      toast.error('执行失败，请检查结果区中的错误信息。');
      logger.error(`[UDB-V3 SQL Console] execute failed: ${error}`);
    } finally {
      busyAction.value = '';
    }
  }

  return {
    sqlText,
    busyAction,
    isSqliteAvailable,
    result,
    history,
    hasSqlText,
    statusLabel,
    statusKind,
    refresh,
    clearResult,
    clearHistory,
    setSql,
    clearSql,
    showTables,
    showSchema,
    useHistoryItem,
    executeCurrent,
  };
}
