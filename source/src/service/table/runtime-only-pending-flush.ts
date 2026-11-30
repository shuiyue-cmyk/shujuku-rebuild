/**
 * service/table/runtime-only-pending-flush.ts — 把 runtime-only 变更物化进聊天 V2 帧。
 *
 * 触发时机（见 runtime-only-pending-state 的问题描述）：
 * - 任何普通（非 skipChatSave）持久化提交之前——兑现文档承诺「随后一次落盘写入即持久化」；
 * - 任何填表构建基底之前——填表基底来自聊天回放，必须先让聊天追上 live runtime，
 *   否则 AI 会把 runtime 里已有的行当作不存在重新 INSERT；
 * - 首楼 seed checkpoint 建立之前——seed 会重载运行时，未落盘的行会被直接丢弃。
 *
 * 做法：对登记的表，以当前运行时内容写一条 source:'system' 的 sheet_replace 增量到
 * 最新可追加的 AI 楼层；与聊天回放内容完全一致的表跳过（避免无意义的日志条目）。
 * 不推进 runtime revision（runtime 本身没有变化），不作为填表记录（不推进调度）。
 */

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

/**
 * 读取 live runtime 的当前内容。
 *
 * SqlTableService.getCurrentData() 在引擎未就绪或导出失败时按既有 dataStale 契约回落到
 * 共享 JSON 视图——那份视图可能停留在写入前状态，拿它写回聊天会把陈旧数据固化成楼层帧。
 * 因此 SQLite 模式优先走严格导出：导出不可用就返回 null，让本次 flush 保留登记、下次再试。
 */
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

/**
 * 回放到目标楼层，找出运行时内容与聊天不一致的表。回放失败时保守地返回全部候选表：
 * 多写一条与既有状态相同的 sheet_replace 是幂等的，漏写才会丢数据。
 */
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

/** 持锁重算后无可落盘内容的内部哨兵：apply 以 precondition 失败上浮（登记已在持锁内条件化清空），flush 层据此确认并返回。 */
const NOTHING_TO_FLUSH_ERROR_ACU = '__ACU_RUNTIME_ONLY_FLUSH_NOTHING_TO_FLUSH__';

export async function flushRuntimeOnlyPendingChanges_ACU(reason: string): Promise<RuntimeOnlyPendingFlushResult_ACU> {
  const scope = currentScope_ACU();
  const markSeqAtStart = getRuntimeOnlyPendingMarkSeq_ACU();
  const pending = readRuntimeOnlyPendingSheets_ACU(scope);
  if (!pending) return { flushed: false, sheetKeys: [] };

  // T0 快路径预检（锁外）：全部一致时直接清登记返回，不进提交事务。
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
    // 无待落盘表且没有删除 tombstone：登记已由并发写者消化。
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
  // 比对期间又有新登记（可能正是 T0 候选表被再次写入）：不在锁外按旧快照清账，交给下面持锁重算
  if (divergedSheetKeys.length === 0 && !requiresFullSnapshot && getRuntimeOnlyPendingMarkSeq_ACU() === markSeqAtStart) {
    // T0 候选集与回放一致，无需落盘：按集合清除 T0 候选（回放比对窗口内并发写者新登记
    // 的表不在 T0 集合内，不受影响）；持锁后的最终确认仍由事务内重算兜底。
    clearRuntimeOnlyPendingSheetKeys_ACU(scope, candidateSheetKeys, { dropAllFlag: pending.all });
    logDebug_ACU(`[RuntimeOnlyFlush] ${reason}: 运行时与聊天回放一致，无需落盘（${candidateSheetKeys.join('、')}）。`);
    return { flushed: false, sheetKeys: [] };
  }

  // 事务内重建（持锁后 fresh strict export）：T0 快照可能已过期——并发第二写者在
  // 快照读取与抢锁之间提交时，旧快照会把它已提交的结果回滚掉。写入集、目标楼层与
  // operations 一律以持锁后的最新运行时为准；T0 值仅作提交选项回退。writeSet 取全部
  // 候选表（⊇ 持锁重算后的任何分歧集），保证重算新增的分歧表也在锁覆盖范围内。
  let flushedSheetKeys: string[] | null = null;
  let flushedMessageIndex: number | null = null;
  // 持锁内清账账目：apply 成功分支在持锁中按「本次实际落盘集」清除登记；若随后的
  // persist 失败，失败路径据此补登记（等价于「失败完全不清」，见下方失败分支）。
  let successClearedSheetKeys: string[] | null = null;
  let successClearedAllFlag = false;
  const commitResult = await runTableUpdateCommit_ACU<null>({
    source: 'system',
    reason: `runtime_only_flush:${reason}`,
    isolationKey: scope.isolationKey,
    writeSet: requiresFullSnapshot
      ? [{ kind: 'all' as const }]
      : candidateSheetKeys.map(sheetKey => ({ kind: 'sheet' as const, sheetKey })),
    // 运行时本身没有变化，只是把它写回聊天：不推进 runtime revision，
    // 否则会让并发填表已捕获的 baseRevision 误判为冲突。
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
      // 登记表在持锁期间已从运行时消失：无可落盘内容，与 T0 同语义（按 T0 登记集合清空）。
      // 清账在持锁中执行：mark 同样只在提交锁内发生，清账与并发 mark 互斥，不存在
      // 「放锁到清除之间」的误清窗口。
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
      // 并发写者已把内容物化进聊天：与回放一致，无需落盘。持锁内按重算后的候选集条件化清空；
      // 锁等待期间并发登记的新表不在 T0 候选内，不受影响。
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
    // 成功清除在持锁中执行（apply 回调末尾，先于 persist）：只清除本次实际落盘的表集合。
    // 放锁前后并发写者新登记的表都不在清除集内，登记保留到下一次落盘机会。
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
      // 登记已在事务内（持锁中）按重算候选集条件化清空，这里不再重复清除。
      logDebug_ACU(`[RuntimeOnlyFlush] ${reason}: 持锁重算后运行时与聊天回放一致，无需落盘（${candidateSheetKeys.join('、')}）。`);
      return { flushed: false, sheetKeys: [] };
    }
    // persist 失败发生在 apply 持锁清除之后：失败路径必须等价于「完全不清」，
    // 把本次清除过的表补登记回去。补登记是纯加法，不会吞掉并发写者新登记的表。
    const successClearedKeysSnapshot: string[] | null = successClearedSheetKeys;
    if (successClearedKeysSnapshot !== null && successClearedKeysSnapshot.length > 0) {
      markRuntimeOnlyPendingSheets_ACU(scope, { all: successClearedAllFlag, sheetKeys: successClearedKeysSnapshot });
    }
    logWarn_ACU(`[RuntimeOnlyFlush] ${reason}: 运行时未落盘变更写回聊天失败，保留登记待下次重试：${commitResult.error || 'unknown error'}`);
    return { flushed: false, sheetKeys: divergedSheetKeys, error: commitResult.error };
  }

  // 成功：登记清除已在事务内（持锁中）完成，放锁后不再全量清——否则放锁到清除之间的
  // 微任务窗口里，并发写者（runTableUpdateCommit 持锁 markRuntimeOnlyPendingSheets）新
  // 登记的 sheet 会被误清且未落盘。
  const finalSheetKeys = flushedSheetKeys ?? divergedSheetKeys;
  const finalMessageIndex = flushedMessageIndex ?? targetMessageIndex;
  logDebug_ACU(`[RuntimeOnlyFlush] ${reason}: 已把运行时未落盘变更写回 AI 楼层 #${commitResult.messageIndex ?? finalMessageIndex}：${finalSheetKeys.join('、')}。`);
  return { flushed: true, sheetKeys: finalSheetKeys, messageIndex: commitResult.messageIndex ?? finalMessageIndex };
}
registerRuntimeOnlyPendingFlusher_ACU(flushRuntimeOnlyPendingChanges_ACU);
