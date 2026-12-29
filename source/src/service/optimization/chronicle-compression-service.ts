/**
 * service/optimization/chronicle-compression-service.ts
 * 纪要压缩业务与自动压缩调度：从旧 presentation/bootstrap 抽取至 service 层，
 * 由新版页面、公开接口与启动钩子共同调用。
 */
import { topLevelWindow_ACU } from '../../shared/env';
import { SillyTavern_API_ACU, type ACUMessage } from '../../shared/host-api';
import { isSummaryOrOutlineTable_ACU, logDebug_ACU, logError_ACU, logWarn_ACU } from '../../shared/utils';
import { getPhysicalTableNameForSheet_ACU } from '../../shared/sheet-identity';
import {
  currentChatFileIdentifier_ACU,
  currentJsonTableData_ACU,
  getCurrentIsolationKey_ACU,
  settings_ACU,
} from '../runtime/state-manager';
import { getTableLockIdentitiesForSheet_ACU } from '../runtime/helpers-table-lock';
import {
  ensureGlobalNameMapperForDDLs_ACU,
  getNameMapper,
  resolveRuntimeEffectiveDDL_ACU,
} from '../runtime/template-vars/name-mapper';
import { getCurrentWorldbookConfig_ACU } from '../settings/settings-readers';
import { getLatestTableAppendMessageIndexFromChat_ACU } from '../table/table-history';
import { ensureStorageProviderReady_ACU, getActiveStorageProvider } from '../table/table-storage-strategy';
import { runTableUpdateCommit_ACU } from '../table/table-update-commit';
import { enqueueSummaryVectorIndexFlush_ACU } from '../vector/summary-vector-index-flush-queue';
import { findSummaryTableSelection_ACU } from '../vector/summary-vector-index-scope-resolver';
import { refreshMergedDataAndNotify_ACU } from '../worldbook/pipeline';
import type { TokenSavingsItem_ACU } from './token-savings';

export interface ChronicleCompressionScope_ACU {
  chatKey: string;
  isolationKey: string;
  sheetKey: string;
  column: string;
}

function quoteIdentifier_ACU(identifier: string): string {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function ensureNameMapperForChronicle_ACU(tableData: Record<string, any>): boolean {
  const activeProvider = getActiveStorageProvider();
  if (activeProvider?.mode === 'sqlite') {
    if (typeof activeProvider.refreshNameMapperForData_ACU !== 'function') {
      logWarn_ACU('[ChronicleCompression] 活跃 SQLite runtime 不支持 owner-aware 映射刷新，已拒绝本次表名解析。');
      return false;
    }
    if (!activeProvider.refreshNameMapperForData_ACU(tableData as any)) {
      logWarn_ACU('[ChronicleCompression] 活跃 SQLite runtime 未能发布本次快照的映射，已拒绝本次表名解析。');
      return false;
    }
    return true;
  }
  const ddlMap = new Map<string, string>();
  for (const [sheetKey, sheet] of Object.entries(tableData || {})) {
    if (!sheetKey.startsWith('sheet_') || !sheet || typeof sheet !== 'object') continue;
    const runtimeTableName = getPhysicalTableNameForSheet_ACU(tableData, sheetKey);
    const ddl = resolveRuntimeEffectiveDDL_ACU(
      sheet as any,
      (sheet as any).uid || sheetKey,
      runtimeTableName,
    ).effectiveDDL;
    ddlMap.set(runtimeTableName, ddl);
  }
  ensureGlobalNameMapperForDDLs_ACU(ddlMap);
  return true;
}

export function listChronicleCompressionItems_ACU(data = currentJsonTableData_ACU): {
  scope: ChronicleCompressionScope_ACU;
  items: TokenSavingsItem_ACU[];
} | null {
  const chatKey = currentChatFileIdentifier_ACU;
  if (!chatKey || chatKey === 'unknown_chat_init') return null;
  const selection = findSummaryTableSelection_ACU(undefined, data);
  if (!selection || selection.table.name?.trim() === '总体大纲') return null;
  const { summaryKey: sheetKey, table } = selection;
  const content: unknown[][] = table.content;
  const headers = content[0] ?? [];
  const normalized = headers.map(header => String(header ?? '').replace(/\s+/g, ''));
  const columnIndex = ['纪要', 'chronicle_entry', '纪要正文', '纪要内容', '事件纪要', '详细纪要', '正文']
    .map(alias => normalized.indexOf(alias))
    .find(index => index > 0);
  if (columnIndex === undefined || normalized.lastIndexOf(normalized[columnIndex]) !== columnIndex) return null;
  const column = String(headers[columnIndex]);
  const codeIndex = normalized.findIndex(header => header === '编码索引' || header === 'code_index');
  const locks = getTableLockIdentitiesForSheet_ACU(sheetKey, table.content);
  const blockedCells = new Set(locks.cellPairs.filter(([, name]) => name === column).map(([rowId]) => rowId));
  const columnLocked = locks.colNames.has(column);
  const items = content.slice(1).flatMap((row, index): TokenSavingsItem_ACU[] => {
    if (!Array.isArray(row)) return [];
    const id = String(row[0] ?? '');
    const original = row[columnIndex];
    if (!id.trim() || typeof original !== 'string' || !original.trim()) return [];
    const locked = columnLocked || locks.rowIds.has(id) || blockedCells.has(id);
    const label = String(row[codeIndex] ?? '').trim() || '第 ' + (index + 1) + ' 条纪要';
    return [{ id, label, original, blocked: locked ? '纪要已锁定' : undefined }];
  });
  return { scope: { chatKey, isolationKey: getCurrentIsolationKey_ACU(), sheetKey, column }, items };
}

/** 一批纪要只提交一次，写入前在表格事务内比对预览所依据的原文。 */
export async function replaceChronicleContentsIfUnchanged_ACU(
  scope: ChronicleCompressionScope_ACU,
  replacements: readonly { id: string; original: string; replacement: string }[],
  isCurrent?: () => boolean,
): Promise<void> {
  if (!replacements.length || isCurrent?.() === false) return;
  const { chatKey, isolationKey, sheetKey, column } = scope;
  const writeSet = replacements.map(({ id }) => ({ kind: 'cell' as const, sheetKey, rowId: id, columnKey: column }));
  const reason = 'token-savings:chronicle';
  const result = await runTableUpdateCommit_ACU({
    source: 'manual_crud',
    reason,
    chatKey,
    isolationKey,
    writeSet,
    revisionWriteSet: writeSet,
    targetMessageIndex: -1,
    targetSheetKeys: [sheetKey],
    updateGroupKeys: null,
    trackingSheetKeys: [],
    strictSave: true,
  }, async () => {
    const provider = await ensureStorageProviderReady_ACU();
    if (isCurrent?.() === false) return { success: false, error: '纪要自动压缩已停止。' };
    const latest = listChronicleCompressionItems_ACU();
    const changed = '当前聊天、纪要表或所选纪要已变更，请重新生成预览。';
    if (!latest || latest.scope.chatKey !== chatKey || latest.scope.isolationKey !== isolationKey
      || latest.scope.sheetKey !== sheetKey || latest.scope.column !== column) {
      return { success: false, error: changed };
    }
    const itemsById = new Map(latest.items.map(item => [item.id, item]));
    if (replacements.some(({ id, original }) => itemsById.get(id)?.original !== original || itemsById.get(id)?.blocked)) {
      return { success: false, error: changed };
    }
    const data = currentJsonTableData_ACU;
    if (!data || !ensureNameMapperForChronicle_ACU(data)) return { success: false, error: changed };
    const tableName = getPhysicalTableNameForSheet_ACU(data, sheetKey);
    const mapper = getNameMapper();
    const normalizedColumnName = String(column || '').trim();
    const resolved = mapper.hasColumnName(tableName, normalizedColumnName);
    const englishColName = mapper.resolveColumnName(tableName, normalizedColumnName);
    const chat = SillyTavern_API_ACU.chat;
    const targetMessageIndex = Array.isArray(chat) && chat.length > 0
      ? getLatestTableAppendMessageIndexFromChat_ACU(chat as ACUMessage[], getCurrentIsolationKey_ACU(), settings_ACU)
      : -1;
    if (!resolved || targetMessageIndex < 0) {
      return { success: false, error: '当前纪要表无法保存，请重新打开聊天后再试。' };
    }
    const tableSql = quoteIdentifier_ACU(tableName);
    const columnSql = quoteIdentifier_ACU(englishColName);
    const rowIdSql = quoteIdentifier_ACU('row_id');
    const branches = replacements.map(() => 'WHEN ? THEN ?').join(' ');
    const ids = replacements.map(({ id }) => id);
    const sql = 'UPDATE ' + tableSql + ' SET ' + columnSql + ' = CASE ' + rowIdSql + ' ' + branches
      + ' END WHERE ' + rowIdSql + ' IN (' + ids.map(() => '?').join(', ') + ');';
    const params = [...replacements.flatMap(({ id, replacement }) => [id, replacement]), ...ids];
    const mutation = provider.executeMutation(sql, params);
    if (mutation.errors?.length || mutation.changes !== replacements.length) {
      return { success: false, error: '纪要替换失败，请重新生成预览。', runtimeMutated: (mutation.changes ?? 0) > 0 };
    }
    const tableData = mutation.syncedView ?? provider.getCurrentData();
    if (!tableData) return { success: false, error: '纪要替换失败，请重新打开聊天。', runtimeMutated: true };
    return {
      success: true,
      tableData,
      persist: {
        targetMessageIndex,
        operations: [{
          kind: 'sql_sheet_batch',
          sheetKey,
          statements: [sql],
          params: [params],
          tableName,
          reason: 'manual_crud',
        }],
      },
    };
  });
  if (!result.success) throw new Error(result.error || '纪要保存失败。');
  try {
    await refreshMergedDataAndNotify_ACU();
    logDebug_ACU(`${reason}: Worldbook refreshed after saving [纪要表]`);
    if (isSummaryOrOutlineTable_ACU('纪要表') && getCurrentWorldbookConfig_ACU().summaryVectorIndexModeEnabled === true) {
      try {
        await enqueueSummaryVectorIndexFlush_ACU({ sourceTableKey: sheetKey, reason });
      } catch (flushError) {
        logError_ACU(`${reason}: Summary vector index flush enqueue threw after editing [纪要表].`, flushError);
      }
    }
    try {
      (topLevelWindow_ACU as any).AutoCardUpdaterAPI?._notifyTableUpdate?.({ persisted: true });
    } catch { /* ignore external callback errors */ }
  } catch (error) {
    logWarn_ACU('[TokenSavings] 纪要已保存，刷新失败。', error);
  }
}
