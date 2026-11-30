import { chatMutationDebounceTimer_ACU, _set_chatMutationDebounceTimer_ACU } from '../../service/runtime/state-manager';
import { recoverLostCheckpointsAfterMessageDeletion_ACU } from '../../service/chat/checkpoint-delete-guard';
import { reloadStorageProvider } from '../../service/table/table-storage-strategy';
import { isSqliteMode } from '../../service/table/storage-mode';
import { refreshMergedDataAndNotifyWithUI_ACU } from '../components/pipeline-ui-helpers';
import { findSummaryTable_ACU, buildSummaryVectorIndexArchiveScopeKey_ACU } from '../../service/vector/summary-vector-index-archive-service';
import { markSummaryVectorIndexDirtyForRealign_ACU } from '../../service/vector/summary-vector-index-realign-state';
import { enqueueSummaryVectorIndexFlush_ACU } from '../../service/vector/summary-vector-index-flush-queue';
import { chatHasSummaryVectorMirror_ACU } from '../../service/vector/summary-vector-mirror-rebuild';
import { runScopedRetentionGcAfterFlush_ACU } from '../../service/vector/summary-vector-index-chat-deletion-gc';
import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import { globalMeta_ACU } from '../../data/repositories/profile-repo';
import { currentChatFileIdentifier_ACU, getCurrentIsolationKey_ACU } from '../../service/runtime/state-manager';
import { logDebug_ACU, logError_ACU, logWarn_ACU } from '../../shared/utils';

export const TRAILING_DELAY_MS_ACU = 1200;
export const MAX_WAIT_MS_ACU = 3000;

let generation_ACU = 0;
let firstRequestAt_ACU = 0;
let running_ACU = false;
let pendingAfterRun_ACU = false;
let latestReason_ACU: 'chat_modified_deleted' | 'chat_modified_swiped' = 'chat_modified_swiped';
let pendingDeletion_ACU = false;
let currentRun_ACU: Promise<void> | null = null;

export function scheduleChatMutationRefresh_ACU(reason: 'chat_modified_deleted' | 'chat_modified_swiped'): void {
  latestReason_ACU = reason;
  if (reason === 'chat_modified_deleted') pendingDeletion_ACU = true;
  generation_ACU += 1;

  const now = Date.now();
  if (firstRequestAt_ACU === 0) firstRequestAt_ACU = now;

  if (now - firstRequestAt_ACU >= MAX_WAIT_MS_ACU) {
    clearTimeout(chatMutationDebounceTimer_ACU);
    _set_chatMutationDebounceTimer_ACU(null);
    void runMutationRound_ACU();
    return;
  }

  clearTimeout(chatMutationDebounceTimer_ACU);
  const timer = setTimeout(() => {
    _set_chatMutationDebounceTimer_ACU(null);
    void runMutationRound_ACU();
  }, TRAILING_DELAY_MS_ACU);
  _set_chatMutationDebounceTimer_ACU(timer);
}

export function cancelPendingChatMutationRefresh_ACU(): void {
  clearTimeout(chatMutationDebounceTimer_ACU);
  _set_chatMutationDebounceTimer_ACU(null);
  generation_ACU += 1;
  firstRequestAt_ACU = 0;
  pendingDeletion_ACU = false;
}

export async function flushChatMutationRefreshNow_ACU(): Promise<void> {
  clearTimeout(chatMutationDebounceTimer_ACU);
  _set_chatMutationDebounceTimer_ACU(null);
  try {
    while (running_ACU && currentRun_ACU) await currentRun_ACU;
    await runMutationRound_ACU({ urgent: true });
  } catch (e: any) {
    logWarn_ACU(`[聊天变更] 立即刷新失败: ${e?.message || e}`);
  }
}

function runMutationRound_ACU(options: { urgent?: boolean } = {}): Promise<void> {
  if (running_ACU) {
    pendingAfterRun_ACU = true;
    return currentRun_ACU ?? Promise.resolve();
  }
  const run = executeMutationRound_ACU(options.urgent === true);
  currentRun_ACU = run;
  return run;
}

async function executeMutationRound_ACU(urgent: boolean): Promise<void> {
  running_ACU = true;
  const startedGeneration = generation_ACU;
  firstRequestAt_ACU = 0;
  const roundHasDeletion = pendingDeletion_ACU;
  pendingDeletion_ACU = false;

  try {
    if (roundHasDeletion) {
      try {
        await recoverLostCheckpointsAfterMessageDeletion_ACU();
      } catch (e: any) {
        logError_ACU(`[聊天变更] 删楼 checkpoint 前移恢复失败: ${e?.message}`);
      }
    }

    if (isSqliteMode()) {
      try {
        logDebug_ACU('[SQLite] 聊天变更：重建内存数据库...');
        await reloadStorageProvider();
        logDebug_ACU('[SQLite] 聊天变更：内存数据库重建完成');
      } catch (e: any) {
        logError_ACU(`[SQLite] 聊天变更：数据库重建失败: ${e?.message}`);
      }
    }

    try {
      await (urgent ? refreshMergedDataAndNotifyWithUI_ACU({ skipReadbackWait: true }) : refreshMergedDataAndNotifyWithUI_ACU());
    } catch (e: any) {
      logError_ACU(`[聊天变更] 合并数据与 UI 刷新失败: ${e?.message}`);
    }

    const realignDirtyReason = roundHasDeletion ? 'chat_modified_deleted' : latestReason_ACU;
    const summaryTable = findSummaryTable_ACU();
    if (currentChatFileIdentifier_ACU && summaryTable?.summaryKey) {
      const scopeKey = buildSummaryVectorIndexArchiveScopeKey_ACU({
        chatKey: currentChatFileIdentifier_ACU,
        isolationKey: getCurrentIsolationKey_ACU(),
        sourceTableKey: summaryTable.summaryKey,
      });
      markSummaryVectorIndexDirtyForRealign_ACU(scopeKey, realignDirtyReason);
      const vectorModeEnabled = globalMeta_ACU?.summaryVectorIndexModeGlobal === true;
      const hasExistingIndex = chatHasSummaryVectorMirror_ACU(getChatArray_ACU());
      if (vectorModeEnabled && hasExistingIndex) {
        void enqueueSummaryVectorIndexFlush_ACU({ sourceTableKey: summaryTable.summaryKey, reason: realignDirtyReason })
          .then((queued) => {
            logDebug_ACU(`[交火向量索引] ${realignDirtyReason}: 已入队镜像 flush，scope=${scopeKey}, queued=${queued.queued}, reason=${queued.reason || ''}`);
          })
          .catch((e: any) => {
            logWarn_ACU(`[交火向量索引] ${realignDirtyReason}: 镜像 flush 入队失败（dirty 标记保留）: ${e?.message || e}`);
          });
        void runScopedRetentionGcAfterFlush_ACU({
          chatKey: currentChatFileIdentifier_ACU,
          isolationKey: getCurrentIsolationKey_ACU(),
          sourceTableKey: summaryTable.summaryKey,
        }).catch((): void => undefined);
      } else {
        logDebug_ACU(`[交火向量索引] ${realignDirtyReason}: 已标记 scope=${scopeKey} dirty（向量功能未启用或尚无索引，不入队归档）。`);
      }
    }
  } finally {
    running_ACU = false;
  }

  if (pendingAfterRun_ACU) {
    pendingAfterRun_ACU = false;
    if (generation_ACU > startedGeneration) {
      void runMutationRound_ACU();
    }
  }
}

export function __resetChatMutationSchedulerForTests_ACU(): void {
  clearTimeout(chatMutationDebounceTimer_ACU);
  _set_chatMutationDebounceTimer_ACU(null);
  generation_ACU = 0;
  firstRequestAt_ACU = 0;
  running_ACU = false;
  pendingAfterRun_ACU = false;
  pendingDeletion_ACU = false;
  currentRun_ACU = null;
}
