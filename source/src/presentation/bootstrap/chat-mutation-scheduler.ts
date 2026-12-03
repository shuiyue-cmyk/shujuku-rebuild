/**
 * presentation/bootstrap/chat-mutation-scheduler.ts
 * 楼层删除/滑动事件的代次化调度器：
 * - 用 trailing 防抖聚合快速连续事件（滑动楼层会连发 MESSAGE_SWIPED）；
 * - 用 MAX_WAIT_MS 上限保证事件流不把刷新无限推迟；
 * - 用 generation + running 保证同一时刻最多一轮执行、不并发 reloadStorageProvider；
 * - 执行体内部对 UI 刷新做失败隔离，确保向量索引 dirty 标记不被 UI 异常吞掉。
 *
 * 回滚开关：TRAILING_DELAY_MS 设 500、MAX_WAIT_MS 设 0 即退化为旧的裸 500ms 防抖行为。
 */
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

/** 连续事件停止后多久执行一轮；旧行为是 500ms。 */
export const TRAILING_DELAY_MS_ACU = 1200;
/** 从首次请求算起的最长等待，超过则立即执行，防止事件流无限推迟刷新。 */
export const MAX_WAIT_MS_ACU = 3000;

let generation_ACU = 0;
let chatEpoch_ACU = 0;
let firstRequestAt_ACU = 0;
let running_ACU = false;
let pendingAfterRun_ACU = false;
/** 最近一次调度原因；事件流里取最新一条标记 dirty，避免旧原因覆盖新原因。 */
let latestReason_ACU: 'chat_modified_deleted' | 'chat_modified_swiped' = 'chat_modified_swiped';
/**
 * 本轮是否含删楼（粘性）。删楼后 1.2s 内再滑动，最新原因会变成「滑动」，
 * 但被删楼层携带的 checkpoint 仍需先前移恢复，否则冷回放会把丢失固化。
 * 执行时读取并清零；执行中到达的删楼留给补跑轮。
 */
let pendingDeletion_ACU = false;
/** 最近一次启动的执行轮；立即刷新入口要等它结束再补跑。 */
let currentRun_ACU: Promise<void> | null = null;

/**
 * 触发一次聊天变更刷新请求。同一时刻最多一轮执行；
 * 事件在 trailing 窗口内到达会被聚合，超过 MAX_WAIT_MS 则强制立即执行。
 */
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

/** 取消待执行的调度（聊天切换时调用，避免旧聊天的刷新落到新聊天上）。 */
export function cancelPendingChatMutationRefresh_ACU(): void {
  clearTimeout(chatMutationDebounceTimer_ACU);
  _set_chatMutationDebounceTimer_ACU(null);
  generation_ACU += 1; // 使已排队的 runMutationRound_ACU 变为过期代次
  chatEpoch_ACU += 1;
  pendingAfterRun_ACU = false;
  firstRequestAt_ACU = 0;
  pendingDeletion_ACU = false; // 旧聊天的删楼不能在新聊天上做恢复
}

/**
 * 立即跑完一轮聊天变更刷新（上游 #56）：重新生成时宿主删掉旧回复后会 await MESSAGE_DELETED，
 * 随后读世界书组装正文请求；防抖调度宿主等不到，新请求会带着旧回复的表格结果。
 * 这里撤掉待执行的防抖，等在跑的一轮结束后立刻补跑一轮（删楼恢复 → 存储重建 → 合并刷新含世界书），
 * 跑完才 resolve；跳过前端回读等待，不把它加到正文启动时间里。各步骤失败已在轮内隔离并记日志，
 * 这里永不抛错，宿主照常继续生成。
 */
export async function flushChatMutationRefreshNow_ACU(): Promise<void> {
  const chatEpoch = chatEpoch_ACU;
  const chatKey = currentChatFileIdentifier_ACU;
  clearTimeout(chatMutationDebounceTimer_ACU);
  _set_chatMutationDebounceTimer_ACU(null);
  try {
    while (running_ACU && currentRun_ACU) await currentRun_ACU;
    if (chatEpoch !== chatEpoch_ACU || chatKey !== currentChatFileIdentifier_ACU) return;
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
  const chatEpoch = chatEpoch_ACU;
  const chatKey = currentChatFileIdentifier_ACU;
  const stillCurrent = () => chatEpoch === chatEpoch_ACU && chatKey === currentChatFileIdentifier_ACU;
  firstRequestAt_ACU = 0;
  const roundHasDeletion = pendingDeletion_ACU;
  pendingDeletion_ACU = false;

  try {
    // 删楼轮次先做 checkpoint 前移恢复，再进入冷回放——被删楼层携带的
    // 回放根 / 休眠表 checkpoint 若不先嫁接到幸存楼层，冷回放会把丢失固化。
    // 失败隔离：恢复失败（守卫内部已回滚）不阻断后续冷回放。
    if (roundHasDeletion) {
      try {
        await recoverLostCheckpointsAfterMessageDeletion_ACU();
      } catch (e: any) {
        logError_ACU(`[聊天变更] 删楼 checkpoint 前移恢复失败: ${e?.message}`);
      }
    }

    // 与旧实现保持一致的执行顺序；每步独立隔离，失败不中断后续步骤
    if (stillCurrent() && isSqliteMode()) {
      try {
        logDebug_ACU('[SQLite] 聊天变更：重建内存数据库...');
        await reloadStorageProvider();
        logDebug_ACU('[SQLite] 聊天变更：内存数据库重建完成');
      } catch (e: any) {
        logError_ACU(`[SQLite] 聊天变更：数据库重建失败: ${e?.message}`);
      }
    }

    // UI 刷新失败不允许吞掉向量索引 dirty 标记（否则索引永远不对齐）
    try {
      if (stillCurrent()) await (urgent ? refreshMergedDataAndNotifyWithUI_ACU({ skipReadbackWait: true }) : refreshMergedDataAndNotifyWithUI_ACU());
    } catch (e: any) {
      logError_ACU(`[聊天变更] 合并数据与 UI 刷新失败: ${e?.message}`);
    }

    const realignDirtyReason = roundHasDeletion ? 'chat_modified_deleted' : latestReason_ACU;
    const summaryTable = stillCurrent() ? findSummaryTable_ACU() : null;
    if (currentChatFileIdentifier_ACU && summaryTable?.summaryKey) {
      const scopeKey = buildSummaryVectorIndexArchiveScopeKey_ACU({
        chatKey: currentChatFileIdentifier_ACU,
        isolationKey: getCurrentIsolationKey_ACU(),
        sourceTableKey: summaryTable.summaryKey,
      });
      markSummaryVectorIndexDirtyForRealign_ACU(scopeKey, realignDirtyReason);
      // P2：dirty 标记必须有消费端。楼层删除/滑动后，当向量功能开启且该 scope 已建过
      // 索引时，直接入队重新归档（flush 成功后由队列清除 dirty）。未建过索引的聊天
      // 不入队，避免凭空发起首次建索引产生意外 embedding 费用。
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

  // 执行期间又有新请求（或旧代次被取消但又有新请求）→ 按最新 generation 再跑一轮
  if (pendingAfterRun_ACU) {
    pendingAfterRun_ACU = false;
    if (generation_ACU > startedGeneration) {
      void runMutationRound_ACU();
    }
  }
}

/** 仅供测试重置内部状态。 */
export function __resetChatMutationSchedulerForTests_ACU(): void {
  clearTimeout(chatMutationDebounceTimer_ACU);
  _set_chatMutationDebounceTimer_ACU(null);
  generation_ACU = 0;
  chatEpoch_ACU = 0;
  firstRequestAt_ACU = 0;
  running_ACU = false;
  pendingAfterRun_ACU = false;
  pendingDeletion_ACU = false;
  currentRun_ACU = null;
}
