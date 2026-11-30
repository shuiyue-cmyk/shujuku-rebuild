
import type { Sheet_ACU, TableDataObject_ACU } from '../../shared/models/table-data';
import type { ITableStorageProvider } from '../../shared/table-storage-provider';
import type { TableMutationOperationV2_ACU } from './storage-frame-v2-types';
import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import { logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import { currentChatFileIdentifier_ACU, currentJsonTableData_ACU, getCurrentIsolationKey_ACU, settings_ACU } from '../runtime/state-manager';
import { isSqliteMode } from './storage-mode';
import { loadTableStateFromFramesV2Detailed_ACU } from './storage-frame-v2-replay';
import { getLatestTableAppendMessageIndexFromChat_ACU } from './table-history';
import { ensureStorageProviderReady_ACU } from './table-storage-strategy';
import { runTableUpdateCommit_ACU } from './table-update-commit';
import {
  clearRuntimeOnlyPendingSheetKeys_ACU,
  getRuntimeOnlyPendingMarkSeq_ACU,
  markRuntimeOnlyPendingSheets_ACU,
  readRuntimeOnlyPendingSheets_ACU,
  registerRuntimeOnlyPendingFlusher_ACU,
  type RuntimeOnlyPendingFlushResult_ACU,
} from './runtime-only-pending-state';

function cloneJson_ACU<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function currentScope_ACU(): { chatKey: string; isolationKey: string } {
  return {
    chatKey: String(currentChatFileIdentifier_ACU || ''),
    isolationKey: String(getCurrentIsolationKey_ACU() || ''),
  };
}

function readLiveRuntimeDataStrict_ACU(provider: ITableStorageProvider): TableDataObject_ACU | null {
  const strictExport = (provider as { exportLiveRuntimeDataStrict_ACU?: () => TableDataObject_ACU | null }).exportLiveRuntimeDataStrict_ACU;
  if (typeof strictExport === 'function') return strictExport.call(provider);
  return provider.getCurrentData();
}

async function readRuntimeSnapshot_ACU(): Promise<TableDataObject_ACU | null> {
  if (isSqliteMode()) {
    const provider = await ensureStorageProviderReady_ACU();
    const data = readLiveRuntimeDataStrict_ACU(provider);
    return data ? cloneJson_ACU(data as TableDataObject_ACU) : null;
  }
  return currentJsonTableData_ACU ? cloneJson_ACU(currentJsonTableData_ACU as TableDataObject_ACU) : null;
}

function serializeSheetContent_ACU(sheet: unknown): string {
  const content = (sheet as Sheet_ACU | null)?.content;
  return JSON.stringify(Array.isArray(content) ? content : null);
}

async function resolveDivergedSheetKeys_ACU(
  chat: any[],
  isolationKey: string,
  targetMessageIndex: number,
  runtimeData: TableDataObject_ACU,
  candidateSheetKeys: string[],
  includeReplaySheets = false,
): Promise<string[]> {
  try {
    const replay = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, {
      maxMessageIndex: targetMessageIndex,
      updateRuntimeState: false,
      allowTemporaryTemplateBaseline: true,
    });
    const replayed = replay?.data as Record<string, unknown> | undefined;
    if (!replayed) return candidateSheetKeys;
    const comparedSheetKeys = includeReplaySheets
      ? [...new Set([
        ...candidateSheetKeys,
        ...Object.keys(replayed).filter(key => key.startsWith('sheet_')),
      ])]
      : candidateSheetKeys;
    return comparedSheetKeys.filter(sheetKey => (
      serializeSheetContent_ACU(replayed[sheetKey]) !== serializeSheetContent_ACU((runtimeData as Record<string, unknown>)[sheetKey])
    ));
  } catch (error) {
    logWarn_ACU('[RuntimeOnlyFlush] 回放比对失败，按全部登记表落盘。', error);
    return candidateSheetKeys;
  }
}

const NOTHING_TO_FLUSH_ERROR_ACU = '__ACU_RUNTIME_ONLY_FLUSH_NOTHING_TO_FLUSH__';

export async function flushRuntimeOnlyPendingChanges_ACU(reason: string): Promise<RuntimeOnlyPendingFlushResult_ACU> {
  const scope = currentScope_ACU();
  const markSeqAtStart = getRuntimeOnlyPendingMarkSeq_ACU();
  const pending = readRuntimeOnlyPendingSheets_ACU(scope);
  if (!pending) return { flushed: false, sheetKeys: [] };

  let runtimeData: TableDataObject_ACU | null;
  try {
    runtimeData = await readRuntimeSnapshot_ACU();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logWarn_ACU(`[RuntimeOnlyFlush] ${reason}: 无法读取运行时快照，保留待落盘登记。`, error);
    return { flushed: false, sheetKeys: [], error: message };
  }
  if (!runtimeData) return { flushed: false, sheetKeys: [], error: 'runtime snapshot unavailable' };

  const runtimeSheetKeys = Object.keys(runtimeData).filter(key => key.startsWith('sheet_'));
  const deletedSheetKeys = pending.deletedSheetKeys || [];
  const candidateSheetKeys = pending.all
    ? [...new Set([...runtimeSheetKeys, ...deletedSheetKeys])]
    : [...new Set([...pending.sheetKeys, ...deletedSheetKeys])];
  const requiresFullSnapshot = pending.all || deletedSheetKeys.length > 0
    || candidateSheetKeys.some(sheetKey => !runtimeSheetKeys.includes(sheetKey));
  if (candidateSheetKeys.length === 0 && !requiresFullSnapshot) {
    clearRuntimeOnlyPendingSheetKeys_ACU(scope, pending.sheetKeys, { dropAllFlag: pending.all });
    return { flushed: false, sheetKeys: [] };
  }

  const chat = getChatArray_ACU();
  const targetMessageIndex = getLatestTableAppendMessageIndexFromChat_ACU(chat, scope.isolationKey, settings_ACU);
  if (targetMessageIndex < 0) {
    return { flushed: false, sheetKeys: [], error: 'no AI message to persist runtime-only changes' };
  }

  const divergedSheetKeys = await resolveDivergedSheetKeys_ACU(
    chat,
    scope.isolationKey,
    targetMessageIndex,
    runtimeData,
    candidateSheetKeys,
    pending.all,
  );
  if (divergedSheetKeys.length === 0 && !requiresFullSnapshot && getRuntimeOnlyPendingMarkSeq_ACU() === markSeqAtStart) {
    clearRuntimeOnlyPendingSheetKeys_ACU(scope, candidateSheetKeys, { dropAllFlag: pending.all });
    logDebug_ACU(`[RuntimeOnlyFlush] ${reason}: 运行时与聊天回放一致，无需落盘（${candidateSheetKeys.join('、')}）。`);
    return { flushed: false, sheetKeys: [] };
  }

  let flushedSheetKeys: string[] | null = null;
  let flushedMessageIndex: number | null = null;
  let successClearedSheetKeys: string[] | null = null;
  let successClearedAllFlag = false;
  const commitResult = await runTableUpdateCommit_ACU<null>({
    source: 'system',
    reason: `runtime_only_flush:${reason}`,
    isolationKey: scope.isolationKey,
    writeSet: requiresFullSnapshot
      ? [{ kind: 'all' as const }]
      : candidateSheetKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey })),
    revisionWriteSet: [],
    workingDataMode: 'none',
    initialData: runtimeData,
    targetMessageIndex,
    targetSheetKeys: divergedSheetKeys,
    updateGroupKeys: null,
    trackingSheetKeys: [],
    trackAsUpdate: false,
    skipRuntimeOnlyPendingFlush: true,
    applyMutatesRuntime: false,
  }, async () => {
    // 等锁期间表格或目标楼层都可能变化。写入与待落盘登记的清理以持锁后的快照为准。
    let freshData: TableDataObject_ACU | null;
    try {
      freshData = await readRuntimeSnapshot_ACU();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logWarn_ACU(`[RuntimeOnlyFlush] ${reason}: 持锁后无法读取运行时快照，保留待落盘登记。`, error);
      return { success: false as const, error: message, errorCategory: 'infrastructure' as const };
    }
    if (!freshData) {
      return { success: false as const, error: 'runtime snapshot unavailable', errorCategory: 'infrastructure' as const };
    }
    const freshSheetKeys = Object.keys(freshData).filter(key => key.startsWith('sheet_'));
    const freshDeletedSheetKeys = pending.deletedSheetKeys || [];
    const freshCandidates = pending.all
      ? [...new Set([...freshSheetKeys, ...freshDeletedSheetKeys])]
      : [...new Set([...pending.sheetKeys, ...freshDeletedSheetKeys])];
    const freshChat = getChatArray_ACU();
    const freshTargetMessageIndex = getLatestTableAppendMessageIndexFromChat_ACU(freshChat, scope.isolationKey, settings_ACU);
    if (freshTargetMessageIndex < 0) {
      return { success: false as const, error: 'no AI message to persist runtime-only changes', errorCategory: 'precondition' as const };
    }
    const freshRequiresFullSnapshot = pending.all || freshDeletedSheetKeys.length > 0
      || freshCandidates.some(sheetKey => !freshSheetKeys.includes(sheetKey));
    if (freshCandidates.length === 0 && !freshRequiresFullSnapshot) {
      clearRuntimeOnlyPendingSheetKeys_ACU(scope, pending.sheetKeys, { dropAllFlag: pending.all });
      return { success: false as const, error: NOTHING_TO_FLUSH_ERROR_ACU, errorCategory: 'precondition' as const };
    }
    const freshDivergedSheetKeys = await resolveDivergedSheetKeys_ACU(
      freshChat,
      scope.isolationKey,
      freshTargetMessageIndex,
      freshData,
      freshCandidates,
      pending.all,
    );
    if (freshDivergedSheetKeys.length === 0 && !freshRequiresFullSnapshot) {
      clearRuntimeOnlyPendingSheetKeys_ACU(scope, freshCandidates, { dropAllFlag: pending.all });
      return { success: false as const, error: NOTHING_TO_FLUSH_ERROR_ACU, errorCategory: 'precondition' as const };
    }
    const hasMissingSheet = freshRequiresFullSnapshot && (
      freshDivergedSheetKeys.length === 0
      || freshDivergedSheetKeys.some(sheetKey => !Object.prototype.hasOwnProperty.call(freshData, sheetKey))
    );
    const freshOperations: TableMutationOperationV2_ACU[] = hasMissingSheet
      ? [{ kind: 'data_replace', data: cloneJson_ACU(freshData), reason: 'system' }]
      : freshDivergedSheetKeys.map(sheetKey => ({
        kind: 'sheet_replace',
        sheetKey,
        sheet: cloneJson_ACU((freshData as Record<string, any>)[sheetKey]) as Sheet_ACU,
        reason: 'system',
      }));
    flushedSheetKeys = freshDivergedSheetKeys;
    flushedMessageIndex = freshTargetMessageIndex;
    successClearedSheetKeys = freshDivergedSheetKeys;
    successClearedAllFlag = pending.all;
    clearRuntimeOnlyPendingSheetKeys_ACU(scope, freshDivergedSheetKeys, { dropAllFlag: pending.all });
    return {
      success: true as const,
      value: null,
      tableData: freshData,
      persist: {
        targetMessageIndex: freshTargetMessageIndex,
        targetSheetKeys: freshDivergedSheetKeys,
        operations: freshOperations,
      },
    };
  });

  if (!commitResult.success) {
    if (commitResult.error === NOTHING_TO_FLUSH_ERROR_ACU) {
      logDebug_ACU(`[RuntimeOnlyFlush] ${reason}: 持锁重算后运行时与聊天回放一致，无需落盘（${candidateSheetKeys.join('、')}）。`);
      return { flushed: false, sheetKeys: [] };
    }
    const successClearedKeysSnapshot: string[] | null = successClearedSheetKeys;
    if (successClearedKeysSnapshot !== null && successClearedKeysSnapshot.length > 0) {
      markRuntimeOnlyPendingSheets_ACU(scope, { all: successClearedAllFlag, sheetKeys: successClearedKeysSnapshot });
    }
    logWarn_ACU(`[RuntimeOnlyFlush] ${reason}: 运行时未落盘变更写回聊天失败，保留登记待下次重试：${commitResult.error || 'unknown error'}`);
    return { flushed: false, sheetKeys: divergedSheetKeys, error: commitResult.error };
  }

  const finalSheetKeys = flushedSheetKeys ?? divergedSheetKeys;
  const finalMessageIndex = flushedMessageIndex ?? targetMessageIndex;
  logDebug_ACU(`[RuntimeOnlyFlush] ${reason}: 已把运行时未落盘变更写回 AI 楼层 #${commitResult.messageIndex ?? finalMessageIndex}：${finalSheetKeys.join('、')}。`);
  return { flushed: true, sheetKeys: finalSheetKeys, messageIndex: commitResult.messageIndex ?? finalMessageIndex };
}
registerRuntimeOnlyPendingFlusher_ACU(flushRuntimeOnlyPendingChanges_ACU);
