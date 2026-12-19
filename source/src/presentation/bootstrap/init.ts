// init.ts — 初始化编排（presentation 层：负责事件绑定、UI 初始化、模块串联）
// 从 05_core_tail.js 迁入


import {
  cancelPendingChatMutationRefresh_ACU,
  scheduleChatMutationRefresh_ACU,
  flushChatMutationRefreshNow_ACU,
} from './chat-mutation-scheduler';
import {
  showToastr_ACU
} from '../theme/toast';
import { installHostCompletionCompatibility_ACU } from './host-completion-compat';
import {
  attemptToLoadCoreApis_ACU
} from '../triggers/settings-ui-sync/settings-ui-connect';
import {
  ensureInitialSeedCheckpoint_ACU,
  handleChatCompletionReady_ACU,
  loadPresetAndCleanCharacterData_ACU
} from '../../service/runtime/helpers-remaining';
import {
  SillyTavern_API_ACU
} from '../../shared/host-api';
import {
  currentChatFileIdentifier_ACU,
  resolveGenerationContextForEnded_ACU,
  discardLatestGenerationContext_ACU,
  generationGate_ACU,
  getCurrentIsolationKey_ACU,
  markUserSendIntent_ACU,
  isProcessing_Plot_ACU,
  isQuietLikeGeneration_ACU,
  isRecentUserSendIntent_ACU,
  recordGenerationContext_ACU,
  type AiFloorSignatureEx_ACU,
  recordLastUserSend_ACU,
  settings_ACU,
  shouldProcessAutoTableUpdateForGenerationEnded_ACU,
  markChatChangedForEndedGate_ACU,
  markStoppedSendForRetry_ACU,
  clearStoppedSendRetry_ACU,
  isRetryOfStoppedSend_ACU,
  shouldProcessDecisionRecallForGeneration_ACU,
  shouldProcessPlotForGeneration_ACU,
  shouldProcessSummaryVectorIndexForGeneration_ACU,
  _set_allChatMessages_ACU,
  _set_currentChatFileIdentifier_ACU,
  _set_currentJsonTableData_ACU,
  _set_independentTableStates_ACU,
  _set_isProcessing_Plot_ACU,
  _set_lastTotalAiMessages_ACU,
  _set_wasStoppedByUser_ACU,
  abortController_ACU as activePlotRequest_ACU,
  abortOnChatMutation_ACU,
  clearAutoFillDebounce_ACU
} from '../../service/runtime/state-manager';
import {
  applyTemplateScopeForCurrentChat_ACU,
  loadSettings_ACU
} from '../../service/settings/settings-service';
import {
  releaseAgentGreenlightsOfPreviousChat_ACU,
  resetScriptStateForNewChat_ACU
} from '../../service/worldbook/injection-engine';
import {
  reconcileInterruptedGreenlightWrites_ACU,
  resetPlotAgentWorldbookSessionSnapshot_ACU
} from '../../service/agent/agent-worldbook-takeover';
import { loadAgentWorldbookRuntimeControl_ACU } from '../../service/agent/agent-worldbook-config-meta';
import { getAgentWorldbookRuntimeRevision_ACU } from '../../service/agent/agent-worldbook-runtime-state';
import {
  reloadStorageProvider,
  disposeStorageProvider,
  getRuntimeLifecycleEpoch_ACU,
  hydrateStorageProviderFromSnapshot_ACU
} from '../../service/table/table-storage-strategy';
import { captureCheckpointVaultForCurrentChat_ACU, installCheckpointDeleteGuard_ACU, noteMessagesPresentAtDeletion_ACU } from '../../service/chat/checkpoint-delete-guard';
import { installMaterialCheckpointScheduler_ACU } from '../../service/continuation/agent/agent-checkpoint-scheduler';
import { installChronicleAutoCompression_ACU } from './chronicle-auto-compression';
import { auditDormantDataIntegrity_ACU } from '../../service/template/dormant-data-service';
import { getUiSurface_ACU, showUiSurfaceToast_ACU } from '../../shared/ui-surface-registry';
import {
  createCanonicalSnapshotEnvelope_ACU
} from '../../service/table/canonical-snapshot-envelope';
import {
  isSqliteMode
} from '../../service/table/storage-mode';
import {
  flushRuntimeOnlyPendingChanges_ACU
} from '../../service/table/runtime-only-pending-flush';
import {
  ensureNoActiveProvisionalBridgeForCurrentScope_ACU
} from '../../service/table/manual-catch-up-provisional-bridge';
import {
  loadAllChatMessages_ACU
} from '../../service/worldbook/pipeline';
import {
  discardCoalescedChatSaveOnChatChange_ACU,
  emitMessageUpdated_ACU,
  installChatSavePageHideFlush_ACU,
  registerPostChatSaveListener_ACU,
} from '../../data/gateways/chat-gateway';
import { scanAiFloorSignature_ACU, toAiFloorSignatureEx_ACU } from '../../service/table/auto-fill-echo-guard';
import { cancelContentOptimization_ACU } from '../../service/optimization/content-optimization';
import { abortTableFillRequestsWithStaleTarget_ACU } from '../../service/table/table-fill-target-watch';
import { notifyAcuTauriVersionIfOutdated_ACU } from './tauri-version-gate';
import {
  refreshMergedDataAndNotifyWithUI_ACU
} from '../components/pipeline-ui-helpers';
import {
  cleanChatName_ACU,
  logDebug_ACU,
  logError_ACU,
  logWarn_ACU
} from '../../shared/utils';
import {
  orchestrateAfterCommandsStrategy1_ACU,
  orchestrateAfterCommandsStrategy2_ACU
} from '../../service/plot/plot-orchestrator';
import {
  getSendTextareaValue_ACU,
  setSendTextareaValue_ACU
} from '../../shared/host-input';
import {
  cancelPendingAutoTasks_ACU,
  handleNewMessageDebounced_ACU
} from '../triggers/settings-ui-sync/settings-ui-connect';
import {
  runOptimizationLogicWithUI_ACU
} from '../components/plot-planning-ui';
import { isLocalRecallActive_ACU } from '../../shared/decision-recall-defaults';
import {
  DECISION_RECALL_PENDING_NOTICE_ACU,
  runDecisionRecallWithUI_ACU
} from '../components/decision-recall-ui';
import {
  beginPlotPendingDisguise_ACU,
  shouldBeginPlotPendingDisguise_ACU,
  PLOT_PENDING_NOTICE_ACU,
  SUMMARY_RECALL_PENDING_NOTICE_ACU,
  type PlotPendingDisguiseHandle_ACU,
  restorePlotDraft_ACU,
  settlePlotDraft_ACU,
} from '../components/plot-pending-disguise';
import {
  processSummaryVectorIndexBeforeGenerationWithUI_ACU,
  isSummaryVectorRecallFailure_ACU,
  SUMMARY_RECALL_FAILED_STOP_NOTICE_ACU,
  rebuildCurrentSummaryVectorIndexWithUI_ACU,
  rebuildOutdatedSummaryVectorIndexInBackground_ACU,
  shouldRebuildSummaryVectorIndexWithUI_ACU
} from '../components/summary-vector-index-ui';
import {
  preloadSummaryVectorIndexCacheForCurrentChat_ACU
} from '../../service/vector/summary-vector-index-cache-service';
import {
  restoreSummaryVectorIndexFlushQueueForCurrentChat_ACU
} from '../../service/vector/summary-vector-index-flush-queue';
import {
  cleanupSummaryVectorIndexForDeletedChat_ACU,
  sweepOrphanSummaryVectorIndexFiles_ACU,
} from '../../service/vector/summary-vector-index-chat-deletion-gc';
import { SUMMARY_VECTOR_INDEX_SAFE_GC_GRACE_PERIOD_MS_ACU } from '../../service/vector/summary-vector-index-storage-service';
import {
  checkDeletedChatResurrection_ACU,
  initializeChatDeletionGuard_ACU,
  noteChatSwitchForDeletionGuard_ACU,
  takeDeletedOpenChatCandidate_ACU,
} from '../../service/chat/deleted-chat-resurrection-guard';
import {
  topLevelWindow_ACU
} from '../../shared/env';
import {
  logAutoFillSkip_ACU
} from '../../shared/trigger-diagnostics';
import { bindContinuationInternalAiGenerationStarted_ACU, consumeContinuationInternalAiGenerationEnded_ACU } from '../../service/continuation/internal-ai-events';
import { getContinuationHostGenerationBridge_ACU } from '../../service/continuation/host-generation-bridge-registry';
import { getContinuationRuntime_ACU } from '../../service/continuation/continuation-runtime';
import { notifyChatRebuildSettled_ACU } from './chat-rebuild-events';
import { clearBm25CorpusCache_ACU } from '../../service/vector/summary-vector-hybrid-retrieval';
import { attachMvuAnalysisGate_ACU } from '../../service/runtime/mvu-analysis-gate';
import {
  capturePlotRuntimeScope_ACU,
  isSamePlotRuntimeScope_ACU,
} from '../../service/runtime/plot-runtime/plot-runtime-scope';

// 启动和切聊共用一条重建链。运行期间来了新请求时只补跑最新一轮，避免旧结果覆盖新聊天。
let initChainGeneration_ACU = 0;
let initChainRunning_ACU = false;
// running 被占时到达的轮次登记在此：运行中的链结束后，若代次仍是最新则补跑一次（只补一次）。
let initChainPendingRerun_ACU: { generation: number; label: string; body: () => Promise<void> } | null = null;

function scheduleInitChainRun_ACU(delayMs: number, label: string, body: () => Promise<void>): void {
  initChainGeneration_ACU += 1;
  const scheduledGeneration = initChainGeneration_ACU;
  logDebug_ACU(`[InitChain] 排程「${label}」（代次 ${scheduledGeneration}，延迟 ${delayMs}ms）。`);
  setTimeout(() => { void runInitChainRound_ACU(scheduledGeneration, label, body); }, delayMs);
}

async function runInitChainRound_ACU(scheduledGeneration: number, label: string, body: () => Promise<void>): Promise<void> {
  // ① 代次比对：期间又有新链排程（或旧链被新事件取代），本轮视为过期
  if (scheduledGeneration !== initChainGeneration_ACU) {
    logDebug_ACU(`[InitChain] 「${label}」代次过期（${scheduledGeneration} ≠ 当前 ${initChainGeneration_ACU}），放弃本轮启动重建。`);
    return;
  }
  // ② 抢 running 标志：被占则登记待跑代次（运行中的链结束后，若期间没有更晚排程的
  // 链取代本轮，即登记代次仍是最新代次，则在 finally 中补跑最新登记一次），
  // 避免重建事件在运行窗口内到达时被静默丢弃。
  if (initChainRunning_ACU) {
    initChainPendingRerun_ACU = { generation: scheduledGeneration, label, body };
    logWarn_ACU(`[InitChain] 「${label}」到达时已有重建链在执行，登记待跑代次 ${scheduledGeneration}，运行中的链结束后补跑。`);
    return;
  }
  initChainRunning_ACU = true;
  try {
    await body();
  } catch (bodyError) {
    // 兜底：任何走守卫入口的链不允许产生未处理 rejection；CHAT_CHANGED 链内部有自己的
    // catch（含轻量恢复），走到这里的通常是 initWithChatId 链。
    await recoverDelayedRebuildFailure_ACU(`[InitChain] 「${label}」重建链`, bodyError);
  } finally {
    initChainRunning_ACU = false;
    if (scheduledGeneration === initChainGeneration_ACU) notifyChatRebuildSettled_ACU();
    // 补跑：取最新登记（多次登记只补最新一次，被更晚排程取代的旧代次由 ① 过滤），
    // 仅当登记代次仍是当前最新代次时补跑；补跑前先清登记，防止重复补跑。
    const pendingRerun = initChainPendingRerun_ACU;
    initChainPendingRerun_ACU = null;
    if (pendingRerun && pendingRerun.generation === initChainGeneration_ACU) {
      logDebug_ACU(`[InitChain] 运行中的链已结束，补跑登记的待跑代次 ${pendingRerun.generation}「${pendingRerun.label}」（仅补一次）。`);
      void runInitChainRound_ACU(pendingRerun.generation, pendingRerun.label, pendingRerun.body);
    }
  }
}

// 最近一轮延迟重建中 merged refresh 是否已成功过；异常恢复时避免对同一轮重复刷新
let lastDelayedRebuildRefreshOk_ACU = false;

function describeError_ACU(error: unknown): string {
  return error instanceof Error ? (error.stack || error.message) : String(error);
}

/** 延迟重建/事件处理失败后的兜底：logError 并尽力补调一次已有的轻量恢复（merged refresh）。 */
async function recoverDelayedRebuildFailure_ACU(scope: string, error: unknown): Promise<void> {
  logError_ACU(`${scope} 失败: ${describeError_ACU(error)}`);
  if (lastDelayedRebuildRefreshOk_ACU) return; // 本轮刷新已成功过，无需补救
  try {
    logWarn_ACU(`${scope} 异常后尝试一次轻量恢复（refreshMergedDataAndNotifyWithUI）...`);
    await refreshMergedDataAndNotifyWithUI_ACU();
    lastDelayedRebuildRefreshOk_ACU = true;
  } catch (recoverError) {
    logError_ACU(`${scope} 轻量恢复失败（仅记录，不再重试）: ${describeError_ACU(recoverError)}`);
  }
}

// [从 state-manager.ts 搬入 presentation 层] 安装发送意图捕捉钩子（DOM 事件绑定）
async function ensureInitialSeedCheckpointBeforeGeneration_ACU(reason: string, { allowPendingFirstUserMessage = true } = {}) {
  try {
    // 开局脚本可能只把行写进了运行时（skipChatSave/isImportMode）。seed checkpoint 建立后会
    // 从聊天重载运行时，这些行会被直接丢弃；先写回聊天，聊天有数据时 seed 自然跳过。
    try {
      await flushRuntimeOnlyPendingChanges_ACU(reason);
    } catch (flushError) {
      logWarn_ACU(`[InitialSeed] ${reason} 写回运行时未落盘变更失败，继续初始化 checkpoint:`, flushError);
    }
    const result = await ensureInitialSeedCheckpoint_ACU({ reason, allowPendingFirstUserMessage });
    if ((result as any)?.success && isSqliteMode()) {
      await reloadStorageProvider();
    }
    return result;
  } catch (error) {
    logWarn_ACU(`[InitialSeed] ${reason} 初始化 checkpoint 失败，继续生成流程:`, error);
    return false;
  }
}

/** 休眠数据完整性自检（只读），发现问题经 ui-surface 警告并可跳转数据管理页。 */
function runDormantIntegrityAuditQuietly_ACU(stage: string): void {
  try {
    const audit = auditDormantDataIntegrity_ACU();
    if (!audit.ok) {
      logWarn_ACU(`[休眠自检] ${stage} 审计不可用：${audit.error || '未知错误'}`);
      return;
    }
    if (audit.issues.length === 0) return;
    for (const issue of audit.issues) {
      logWarn_ACU(`[休眠自检] ${stage} 发现问题（${issue.kind}）：${issue.message}`);
    }
    showUiSurfaceToast_ACU({
      kind: 'warning',
      text: `检测到 ${audit.issues.length} 项休眠数据完整性问题（涉及恢复来源缺失或损坏），相关表暂时无法唤醒。详情见数据管理页的「休眠数据」面板。`,
      action: {
        label: '打开数据管理',
        onClick: async () => { await getUiSurface_ACU()?.openSettings?.(); },
      },
    });
  } catch (e: any) {
    logWarn_ACU(`[休眠自检] ${stage} 审计执行失败: ${e?.message}`);
  }
}

function isValidChatFileName_ACU(chatFileName: unknown): boolean {
  return typeof chatFileName === 'string' && chatFileName.trim() !== '' && chatFileName.trim() !== 'null';
}

function hasActiveChatMessages_ACU(): boolean {
  return Array.isArray((SillyTavern_API_ACU as any)?.chat) && ((SillyTavern_API_ACU as any).chat as any[]).length > 0;
}

function notifyRuntimeTableCleared_ACU(): void {
  try {
    (topLevelWindow_ACU as any).AutoCardUpdaterAPI?._notifyTableUpdate?.();
  } catch (_) {}
}

// 此处字段集与 service/worldbook/injection-engine-state.ts resetScriptStateForNewChat_ACU（无效聊天名分支）的手写清空保持同步；
// 差异：本 presentation 层版本额外 disposeStorageProvider()，clearRuntimeForNoActiveChat_ACU 还会 notifyRuntimeTableCleared_ACU()。字段变动需两边同步。
function clearDerivedRuntimeState_ACU(): void {
  clearBm25CorpusCache_ACU();
  disposeStorageProvider();
  _set_currentJsonTableData_ACU(null);
  _set_independentTableStates_ACU({});
  _set_allChatMessages_ACU([]);
  _set_lastTotalAiMessages_ACU(0);
}

function clearRuntimeForNoActiveChat_ACU(chatFileName: unknown): void {
  releaseAgentGreenlightsOfPreviousChat_ACU(false);
  resetPlotAgentWorldbookSessionSnapshot_ACU();
  clearDerivedRuntimeState_ACU();
  _set_currentChatFileIdentifier_ACU('');
  generationGate_ACU.lastUserMessageId = null;
  generationGate_ACU.lastUserMessageText = '';
  generationGate_ACU.lastUserMessageAt = 0;
  generationGate_ACU.lastUserSendIntentAt = 0;
  generationGate_ACU.lastGeneration = null;
  generationGate_ACU.generationSeq = 0;
  generationGate_ACU.activeGenerations = [];
  notifyRuntimeTableCleared_ACU();
  logDebug_ACU(`ACU: No active chat after CHAT_CHANGED (${String(chatFileName)}), runtime table state cleared.`);
}

// 发送意图钩子挂在宿主文档上按目标委托（上游 #59 / #55）：此前挂在 #send_but / #send_textarea
// 节点本身，宿主或其他脚本重建这两个控件后监听随旧节点失效，剧情推进每轮被判「非用户发送」跳过，
// 要等切换聊天的重装路径才恢复。委托不依赖节点身份；按文档幂等安装（标记写在文档上，
// 插件被重新注入时也不会叠出第二份监听），capture 阶段先于酒馆自身发送逻辑执行。
const SEND_INTENT_DOC_MARK_ACU = '__ACU_sendIntentDelegated';

function installSendIntentCaptureHooks_ACU() {
  try {
    const doc: any = (window.parent || window).document || document;
    if (!doc || doc[SEND_INTENT_DOC_MARK_ACU]) return;
    const isWithin = (event: Event, selector: string): boolean => {
      const target = event.target as Element | null;
      return typeof target?.closest === 'function' && !!target.closest(selector);
    };
    const onSendPointer = (event: Event): void => {
      if (isWithin(event, '#send_but')) markUserSendIntent_ACU();
    };
    for (const eventType of ['click', 'pointerup', 'touchend']) {
      doc.addEventListener(eventType, onSendPointer, true);
    }
    doc.addEventListener('keydown', (event: KeyboardEvent) => {
      try {
        if (!isWithin(event, '#send_textarea')) return;
        // 旧版 WebKit 的输入法上屏事件可能只提供 229，仍须排除在发送动作之外。
        if (event.isComposing || event.keyCode === 229) return;
        const key = event.key || event.code;
        if ((key === 'Enter' || key === 'NumpadEnter') && !event.shiftKey) {
          markUserSendIntent_ACU();
        }
      } catch (err) {}
    }, true);
    doc[SEND_INTENT_DOC_MARK_ACU] = true;
  } catch (e) {
    // ignore
  }
}

/**
 * 测试钩子：直接安装发送意图捕获（业务路径由 mainInitialize / CHAT_CHANGED / 重装路径调用）。
 * IME 上屏回车的过滤属于门控正确性，需要能在 jsdom 里按元素实例重绑后逐个事件断言。
 */
export const __installSendIntentCaptureHooksForTests_ACU = installSendIntentCaptureHooks_ACU;

/**
 * [mid-run 复检] 延迟重建链长 await 之间的低成本复检：排程时捕获的聊天身份/存储 epoch
 * 与当前值比对，不等 ⇒ 期间发生了切聊（或旧实例被 dispose），调用方 early return，避免脏写。
 * epoch 来源与阶段 D 共用 getRuntimeLifecycleEpoch_ACU（dispose 时 +1，本链自身的 reload/hydrate
 * 不推进 epoch，故无自误杀）；单测 mock 未提供该导出时读取走 try/catch 降级为仅比对聊天身份。
 */
function shouldAbortDelayedRebuildMidRun_ACU(scheduledChatIdentifier: string, scheduledEpoch: number | undefined, stage: string): boolean {
  if (scheduledChatIdentifier && currentChatFileIdentifier_ACU !== scheduledChatIdentifier) {
    logDebug_ACU(`ACU: Skip delayed chat rebuild mid-run at ${stage} because active chat already changed to "${currentChatFileIdentifier_ACU || '未知'}".`);
    return true;
  }
  if (scheduledEpoch !== undefined) {
    const currentEpoch = readRuntimeLifecycleEpoch_ACU();
    if (currentEpoch !== undefined && currentEpoch !== scheduledEpoch) {
      logDebug_ACU(`ACU: Skip delayed chat rebuild mid-run at ${stage} because storage lifecycle epoch changed (chat switch/dispose during rebuild).`);
      return true;
    }
  }
  return false;
}

function readRuntimeLifecycleEpoch_ACU(): number | undefined {
  try {
    return getRuntimeLifecycleEpoch_ACU();
  } catch {
    return undefined;
  }
}

async function hydrateRefreshedStorage_ACU(
  refreshResult: Awaited<ReturnType<typeof refreshMergedDataAndNotifyWithUI_ACU>>,
  stage: 'CHAT_CHANGED' | 'initWithChatId',
): Promise<void> {
  const logPrefix = `[SQLite] ${stage}`;
  const envelope = refreshResult && !refreshResult.degraded && refreshResult.mergedData
    ? createCanonicalSnapshotEnvelope_ACU({
        data: refreshResult.mergedData,
        chatIdentity: String(currentChatFileIdentifier_ACU || ''),
        isolationKey: getCurrentIsolationKey_ACU(),
        storageMode: 'sqlite',
        lifecycleEpoch: getRuntimeLifecycleEpoch_ACU(),
        source: 'merged_refresh',
      })
    : null;
  let reloadError = stage === 'CHAT_CHANGED' ? '数据库重建失败' : '数据库初始化失败';
  if (envelope) {
    logDebug_ACU(`${logPrefix}: 用 canonical snapshot hydrate 内存数据库...`);
    const hydrated = await hydrateStorageProviderFromSnapshot_ACU(envelope);
    if (hydrated.ok) {
      logDebug_ACU(`${logPrefix}: snapshot hydrate 完成`);
      return;
    }
    if (hydrated.failureCode !== 'stale_load_discarded') {
      logError_ACU(`${logPrefix}: snapshot hydrate 失败: ${hydrated.failureCode || 'unknown'}${hydrated.error ? `: ${hydrated.error}` : ''}`);
      return;
    }
    const detail = stage === 'CHAT_CHANGED' ? `（${hydrated.failureCode}）` : '';
    logDebug_ACU(`${logPrefix}: snapshot 身份漂移${detail}，回退冷 reload。`);
    reloadError = '冷 reload 失败';
  } else {
    logDebug_ACU(`${logPrefix}: merged refresh 未产出可用 canonical（degraded/空数据），回退冷 reload。`);
  }
  try {
    await reloadStorageProvider();
  } catch (error) {
    logError_ACU(`${logPrefix}: ${reloadError}:`, error);
  }
}

async function prepareVectorCacheForChat_ACU(isCurrent: () => boolean): Promise<void> {
  // 向量缓存依赖前一步读出的聊天索引引用，提前预热可能读到上一聊天的索引。
  if (isLocalRecallActive_ACU(settings_ACU?.decisionRecallSettings)) return;
  const vectorCacheResult = await preloadSummaryVectorIndexCacheForCurrentChat_ACU();
  logDebug_ACU(`[交火向量索引] CHAT_CHANGED 缓存预热结果：success=${vectorCacheResult.success}, skipped=${vectorCacheResult.skipped === true}, reason=${vectorCacheResult.reason || 'none'}, chunks=${vectorCacheResult.chunkCount}, indexId=${vectorCacheResult.indexId || 'none'}`);
  if (!isCurrent() || isLocalRecallActive_ACU(settings_ACU?.decisionRecallSettings)) return;
  if (shouldRebuildSummaryVectorIndexWithUI_ACU(vectorCacheResult.reason)) {
    try {
      await rebuildCurrentSummaryVectorIndexWithUI_ACU();
    } catch (rebuildError) {
      logWarn_ACU('[交火向量索引] 失效索引已删除，但普通重建路径执行失败:', rebuildError);
    }
  } else if (vectorCacheResult.success && !vectorCacheResult.skipped) {
    // spv9.2 源文本升级：旧格式索引在后台静默重建，不阻塞 CHAT_CHANGED 后续步骤。
    void rebuildOutdatedSummaryVectorIndexInBackground_ACU().catch((error: any) => {
      logWarn_ACU('[交火向量索引] 旧源文本索引后台重建异常:', error);
    });
  }
  if (!isCurrent()) return;
  const shouldRestoreFlushQueue = !String(vectorCacheResult.reason || '').startsWith('external_files_missing_state_clear');
  if (!shouldRestoreFlushQueue) {
    logWarn_ACU(
      `[交火向量索引] CHAT_CHANGED 跳过 flush 队列恢复：missing-file 状态清理未完成或已进入重建恢复，reason=${vectorCacheResult.reason || 'unknown'}`,
    );
  }
  if (shouldRestoreFlushQueue) try {
    const restoredFlushCount = await restoreSummaryVectorIndexFlushQueueForCurrentChat_ACU();
    if (restoredFlushCount > 0) {
      logDebug_ACU(`[交火向量索引] CHAT_CHANGED 已恢复防抖归档队列：count=${restoredFlushCount}`);
    }
  } catch (restoreFlushError) {
    logWarn_ACU('[交火向量索引] CHAT_CHANGED 恢复防抖归档队列失败:', restoreFlushError);
  }
}

async function runChatChangedDelayedRebuild_ACU(chatFileName: string): Promise<void> {
  try {
    lastDelayedRebuildRefreshOk_ACU = false;
    const scheduledChatIdentifier_ACU = cleanChatName_ACU(chatFileName);
    const scheduledLifecycleEpoch_ACU = readRuntimeLifecycleEpoch_ACU();

    if (scheduledChatIdentifier_ACU && currentChatFileIdentifier_ACU !== scheduledChatIdentifier_ACU) {
      logDebug_ACU(`ACU: Skip delayed chat refresh because active chat already changed to "${currentChatFileIdentifier_ACU || '未知'}".`);
      return;
    }

    if (!hasActiveChatMessages_ACU()) {
      clearRuntimeForNoActiveChat_ACU(chatFileName);
      return;
    }

    // 先重新读取当前聊天持久化消息，再应用 chat_metadata 中的聊天模板快照。
    // 此处是“持久化 → 派生缓存”的唯一重建入口，不能依赖切换前遗留的 TABLE_TEMPLATE/currentJsonTableData。
    await loadAllChatMessages_ACU();
    applyTemplateScopeForCurrentChat_ACU();
    if (shouldAbortDelayedRebuildMidRun_ACU(scheduledChatIdentifier_ACU, scheduledLifecycleEpoch_ACU, 'loadAllChatMessages 后')) return;

    // 阶段 D：合并刷新（一轮 V2 replay，产出 canonical）与 provider hydrate 收敛。
    // 先执行 merged refresh 拿到最终 canonical 数据，SQLite 模式下用 envelope
    // hydrate provider（零 replay）；refresh 失败/degraded/身份漂移时回退冷
    // reloadStorageProvider（保持既有两轮链路的完整语义与 fallback 状态机）。
    // UI 通知由 refreshMergedDataAndNotifyWithUI_ACU 内部完成。
    const refreshResult = await refreshMergedDataAndNotifyWithUI_ACU();
    lastDelayedRebuildRefreshOk_ACU = true; // 本轮合并刷新已成功
    if (shouldAbortDelayedRebuildMidRun_ACU(scheduledChatIdentifier_ACU, scheduledLifecycleEpoch_ACU, 'merged refresh 后')) return;
    if (isSqliteMode()) await hydrateRefreshedStorage_ACU(refreshResult, 'CHAT_CHANGED');

    if (shouldAbortDelayedRebuildMidRun_ACU(scheduledChatIdentifier_ACU, scheduledLifecycleEpoch_ACU, 'snapshot hydrate 后')) return;
    getContinuationRuntime_ACU().orchestrator.restoreDeadlineForCurrentChat();
    const isCurrent = () => !shouldAbortDelayedRebuildMidRun_ACU(scheduledChatIdentifier_ACU, scheduledLifecycleEpoch_ACU, '向量索引预热后');
    await prepareVectorCacheForChat_ACU(isCurrent);
    if (!isCurrent()) return;

    // 聊天切换加载完成后捕获 checkpoint 保管库（删楼恢复的影子基线）。
    try {
      captureCheckpointVaultForCurrentChat_ACU();
    } catch (vaultError: any) {
      logWarn_ACU(`[删楼守卫] CHAT_CHANGED 保管库捕获失败: ${vaultError?.message}`);
    }

    // 加载完成后做休眠完整性自检（只读，发现孤儿即警告）。
    runDormantIntegrityAuditQuietly_ACU('CHAT_CHANGED');

    logDebug_ACU('ACU: Chat data reload and UI refresh triggered after chat change (Delayed).');
  } catch (error) {
    // 同步段已清派生缓存，此处任何失败都要兜底恢复，避免停留空白态
    await recoverDelayedRebuildFailure_ACU('CHAT_CHANGED 延迟重建', error);
  }
}

/**
 * CHAT_CHANGED 分两个阶段处理：
 * - 同步段：中止在飞调用 → 无活动聊天早退 → 立即清派生缓存 → 重置脚本状态 → 重装意图钩子 → 加载预设；
 * - 延迟段：经 scheduleInitChainRun_ACU 互斥守卫入口排程（代次号 + running 标志，参照 chat-mutation-scheduler）。
 * 整体 try/catch 兜底，确保不再产生未处理 rejection。
 */
// 每次 CHAT_CHANGED 处理开始时递增：处理过程中有 await，期间又切了聊天时，旧处理器回来后
// 不得再排程——排程会推高代次，把新聊天已排好的重建判成过期。
let chatChangedHandlerSeq_ACU = 0;
let startupChatPollTimer_ACU: ReturnType<typeof setInterval> | undefined;

function stopStartupChatPoll_ACU(): void {
  clearInterval(startupChatPollTimer_ACU);
  startupChatPollTimer_ACU = undefined;
}

async function handleChatChangedEvent_ACU(chatFileName: string): Promise<void> {
  const handlerSeq = ++chatChangedHandlerSeq_ACU;
  initChainGeneration_ACU += 1;
  if (isValidChatFileName_ACU(chatFileName)) stopStartupChatPoll_ACU();
  try {
    logDebug_ACU(`ACU CHAT_CHANGED event: ${chatFileName}`);

    // [中止] 切聊天时中止所有在飞的依赖楼层的 API 调用
    //（表格填表/生理追踪等），避免用旧上下文的结果写入当前状态。
    abortOnChatMutation_ACU();
    cancelContentOptimization_ACU('切换聊天，已取消在途正文优化。');
    // 还在组装提示词的填表请求没登记进上面的全局中止表；它们的目标楼层已换成新聊天的楼层，按目标守卫当场中止，
    // 免得拿新聊天的世界书 / 角色数据拼进旧聊天的请求白花一次调用。
    abortTableFillRequestsWithStaleTarget_ACU();

    // [跨聊填表守卫] 清掉上一聊天遗留的自动填表防抖定时器（500ms 窗口）。
    // 它原本只被下一次同类事件覆盖清除，CHAT_CHANGED 链不碰它：切聊天后到期的旧定时器
    // 会在新聊天上跑填表（旧事件缺整数 message_id 时没有 intent 可复检，落到末楼-1 兜底）。
    clearAutoFillDebounce_ACU();
    cancelPendingAutoTasks_ACU('chat_changed');
    cancelPendingChatMutationRefresh_ACU();
    regenerateAwaitingDeletion_ACU = false;
    foregroundTurnStopped_ACU = false;

    const hasValidChatFileName_ACU = isValidChatFileName_ACU(chatFileName);
    if (!hasValidChatFileName_ACU && !hasActiveChatMessages_ACU()) {
      clearRuntimeForNoActiveChat_ACU(chatFileName);
      notifyChatRebuildSettled_ACU();
      return;
    }

    // [修复] 换卡/换聊天时立即丢弃所有派生缓存。
    // 后续延迟阶段只从当前聊天持久化 metadata / 消息日志重建，避免旧表和旧模板在窗口期继续显示。
    if (hasValidChatFileName_ACU) {
      clearDerivedRuntimeState_ACU();
      notifyRuntimeTableCleared_ACU();
      if (isSqliteMode()) logDebug_ACU('[SQLite] CHAT_CHANGED: 立即销毁旧数据库实例');
    }

    await resetScriptStateForNewChat_ACU(chatFileName, { reason: 'chat_changed' });
    // reset 已作废上一会话的 Agent 开关缓存；记下本会话 revision，预加载迟到时自行放弃（上游 1.3.6）。
    const agentRuntimeRevision_ACU = getAgentWorldbookRuntimeRevision_ACU();

    // [触发门控] generationGate 重置已搬到 service 层的 resetScriptStateForNewChat_ACU 中

    // [触发门控] 每次切换聊天都尝试安装一次 capture 钩子（防止 DOM 重新渲染导致丢失）
    installSendIntentCaptureHooks_ACU();

    // [剧情推进] 切换聊天时加载预设
    await loadPresetAndCleanCharacterData_ACU();
    if (handlerSeq !== chatChangedHandlerSeq_ACU) {
      logDebug_ACU(`ACU CHAT_CHANGED: ${chatFileName} 的处理期间已切到别的聊天，交给新聊天的处理排程重建。`);
      return;
    }
    // Agent 世界书功能开关：只读开关、不扫描候选；失败只关本会话 Agent，剧情推进开跑前会再补读。
    restorePlotDraft_ACU();
    reloadAgentWorldbookControl_ACU(agentRuntimeRevision_ACU);

    // [新增] 切换角色卡（聊天）时，强制从新聊天记录的本地数据读取最新的表格并刷新UI
    logDebug_ACU('ACU: Chat changed, forcing reload of table data from new chat history.');

    // 排程 1200ms 延迟重建链：排程即递增代次号；同名聊天连续两次事件时，
    // 后排程者的代次更新，先到的定时器因代次不等被放弃，两个定时器不会并发重建。
    scheduleInitChainRun_ACU(1200, 'CHAT_CHANGED', () => runChatChangedDelayedRebuild_ACU(chatFileName));
  } catch (error) {
    // 同步段在清缓存后任一 await 抛错：logError + 尽力一次轻量恢复
    if (handlerSeq === chatChangedHandlerSeq_ACU) {
      await recoverDelayedRebuildFailure_ACU('CHAT_CHANGED 处理', error);
      if (handlerSeq === chatChangedHandlerSeq_ACU) notifyChatRebuildSettled_ACU();
    }
  }
}

// [幂等卫兵] mainInitialize_ACU 此前无自身幂等：重复进入（首次挂载失败 release 后二次启动 /
// 同 eventSource 二次调用）会重复注册全部事件监听（double-fire 主路径）并泄漏 chatId 轮询
// 定时器。一次成功初始化即置位；core APIs 加载失败不置位，保留原有「失败后可重试」语义。
// 不做全量 off 配对（大重构超范围），卫兵封死 double-fire 主路径。
let mainInitializeDone_ACU = false;

// 发送租约用的两个计数：宿主「停止生成」次数与聊天切换次数。宿主切聊天时 chat 数组可能原地复用，
// 不能只靠数组身份判断「还是不是这次发送」。
function reloadAgentWorldbookControl_ACU(revision: number): void {
  void reconcileInterruptedGreenlightWrites_ACU()
    .catch(error => logWarn_ACU('[Agent世界书] 未能完成上一次世界书放行的恢复。', error))
    .then(() => loadAgentWorldbookRuntimeControl_ACU(revision));
}

let hostGenerationStopSeq_ACU = 0;
let chatChangeEpoch_ACU = 0;

interface SendLease_ACU {
  /** 这次发送仍有效：之后没停止过生成、没切换过聊天或隔离标识。 */
  isActive: () => boolean;
  /** 失效原因是宿主停止了生成（用户按了停止）。 */
  stoppedByHost: () => boolean;
}

/** 捕获「这次发送」的租约。 */
function captureSendLease_ACU(): SendLease_ACU {
  const stopSeq = hostGenerationStopSeq_ACU;
  const chatEpoch = chatChangeEpoch_ACU;
  const chatKey = currentChatFileIdentifier_ACU;
  const isolationKey = getCurrentIsolationKey_ACU();
  return {
    isActive: () => hostGenerationStopSeq_ACU === stopSeq
      && chatChangeEpoch_ACU === chatEpoch
      && currentChatFileIdentifier_ACU === chatKey
      && getCurrentIsolationKey_ACU() === isolationKey,
    stoppedByHost: () => hostGenerationStopSeq_ACU !== stopSeq,
  };
}

// 本库自己停掉宿主生成（召回 / 规划失败）时宿主照样派发 GENERATION_STOPPED。那不是用户终止：
// 不能把它记成「用户终止」，否则会连带掐掉正在跑的、与这次发送无关的填表。
let selfHostStopAt_ACU = 0;
const SELF_HOST_STOP_WINDOW_MS_ACU = 2_000;

// 本轮正文已被停止（上游 issue #51）：宿主停止时按 GENERATION_ENDED → GENERATION_STOPPED 的顺序派发，
// 有的宿主还会在停止后再交付一次本轮结束事件。停止时作废已排队的自动任务，并记住「本轮已停」，
// 挡住停止之后才到的同轮结束事件；下一轮正文生成（非 quiet / dryRun / 插件自动触发）开始时恢复。
// 只管自动链，不碰填表自身的 wasStoppedByUser，手动填表照常可用。
let foregroundTurnStopped_ACU = false;
/**
 * 上游 #56：前台 regenerate 已开始、宿主还没删旧回复。宿主删完会 await MESSAGE_DELETED 再读世界书，
 * 所以这一次删楼要当场跑完回滚与世界书刷新再放行；用完即清，停止 / 结束 / 其它前台生成也清掉。
 */
let regenerateAwaitingDeletion_ACU = false;

/**
 * 召回期间这次发送已失效。用户按了停止：宿主已停，无需再做；
 * 其它原因（切聊天、宿主重载当前聊天、隔离标识变化）：宿主生成并未被中止，记忆不可信，停掉它。
 */
function stopSendAfterLostLease_ACU(lease: SendLease_ACU): void {
  if (lease.stoppedByHost()) {
    logDebug_ACU('[交火模式纪要索引] 召回期间用户已停止生成，本次发送不再继续后续处理。');
    return;
  }
  logWarn_ACU('[交火模式纪要索引] 召回期间聊天已切换或重载，本次生成已停止。');
  stopHostGeneration_ACU();
  showToastr_ACU('warning', '召回期间聊天已切换或重载，本次生成已停止，请重新发送。', '交火召回');
}

function stopHostGeneration_ACU(): void {
  selfHostStopAt_ACU = Date.now();
  try {
    if (SillyTavern_API_ACU && typeof SillyTavern_API_ACU.stopGeneration === 'function') SillyTavern_API_ACU.stopGeneration();
    else if ((window as any).SillyTavern?.stopGeneration) (window as any).SillyTavern.stopGeneration();
  } catch (e) {}
}

/**
 * 启动时已有聊天的初始化链（原 mainInitialize_ACU 内的 initWithChatId 闭包）。
 * 经 scheduleInitChainRun_ACU 与 CHAT_CHANGED 延迟链共用互斥守卫。
 */
export async function runStartupChatInit_ACU(chatId: string): Promise<void> {
  lastDelayedRebuildRefreshOk_ACU = false;
  logDebug_ACU(`ACU: Initializing with current chat on load: ${chatId}`);
  await resetScriptStateForNewChat_ACU(chatId, { reason: 'startup_restore' });
  const agentRuntimeRevision_ACU = getAgentWorldbookRuntimeRevision_ACU();
  // 与 CHAT_CHANGED 链一致，每个 await 之后复核聊天身份；切了聊天就停下，
  // 交给随后补跑的 CHAT_CHANGED 链，避免把旧聊天的表以新聊天身份 hydrate / 发布。
  const scheduledChatIdentifier_ACU = String(currentChatFileIdentifier_ACU || '');
  const abortedMidRun = (stage: string, epoch?: number) => shouldAbortDelayedRebuildMidRun_ACU(scheduledChatIdentifier_ACU, epoch, `initWithChatId ${stage}`);
  await loadPresetAndCleanCharacterData_ACU();
  if (abortedMidRun('预设加载后')) return;
  restorePlotDraft_ACU();
  reloadAgentWorldbookControl_ACU(agentRuntimeRevision_ACU);
  
  // 再次强制刷新数据和UI，确保初始加载时表格显示正确
  await loadAllChatMessages_ACU();
  if (abortedMidRun('loadAllChatMessages 后')) return;
  applyTemplateScopeForCurrentChat_ACU();

  // [provisional bridge] 启动加载当前聊天后统一恢复门：
  // 若上次运行崩溃留下 active provisional bridge（原 full 被暂存、临时根在链上），
  // 在首次读写前自动 finalize（有已提交 bucket）或 rollback（零提交）；
  // 无法证明安全时记录错误并 fail-closed，避免在残留拓扑上继续写入。
  const bridgeGate = await ensureNoActiveProvisionalBridgeForCurrentScope_ACU();
  if (!bridgeGate.ok) {
    logError_ACU(`[ManualCatchUpBridge] 启动恢复残留 provisional bridge 失败：${(bridgeGate as { ok: false; error: string }).error}`);
  }
  if (abortedMidRun('provisional bridge 恢复后')) return;
  const scheduledLifecycleEpoch_ACU = readRuntimeLifecycleEpoch_ACU();

  // 阶段 D：启动补偿同样收敛为“一轮 merged refresh → snapshot hydrate”。
  // 老卡（有聊天历史）从聊天记录合并数据建表；新卡（无数据）由 refresh
  // 走 guide/模板基底，hydrate 失败或 degraded 时回退冷 reload。
  const refreshResult = await refreshMergedDataAndNotifyWithUI_ACU();
  lastDelayedRebuildRefreshOk_ACU = true;
  if (abortedMidRun('merged refresh 后', scheduledLifecycleEpoch_ACU)) return;

  // 初始加载完成后捕获 checkpoint 保管库（删楼恢复的影子基线）。
  try {
      captureCheckpointVaultForCurrentChat_ACU();
  } catch (e: any) {
      logWarn_ACU(`[删楼守卫] initWithChatId 保管库捕获失败: ${e?.message}`);
  }

  // 初始加载完成后做休眠完整性自检（只读，发现孤儿即警告）。
  runDormantIntegrityAuditQuietly_ACU('initWithChatId');

  if (isSqliteMode()) await hydrateRefreshedStorage_ACU(refreshResult, 'initWithChatId');
  const isCurrent = () => !abortedMidRun('snapshot hydrate 后', scheduledLifecycleEpoch_ACU);
  if (!isCurrent()) return;
  getContinuationRuntime_ACU().orchestrator.restoreDeadlineForCurrentChat();
  await prepareVectorCacheForChat_ACU(isCurrent);
}

export   function mainInitialize_ACU() {

    logDebug_ACU('ACU_INIT_DEBUG: mainInitialize_ACU called.');
    if (mainInitializeDone_ACU) {
      logDebug_ACU('ACU_INIT_DEBUG: mainInitialize_ACU already done; skip re-entry (no re-registration, no duplicate toast).');
      return;
    }
    if (attemptToLoadCoreApis_ACU()) {
      mainInitializeDone_ACU = true;
      logDebug_ACU('AutoCardUpdater Initialization successful! Core APIs loaded.');
      showToastr_ACU('success', '数据库已加载！', '数据库');
      // [版本闸门] TT 宿主低于要求基线（ACU_REQUIRED_TAURITAVERN_VERSION）时弹模态提醒升级。不 await：模态窗由用户自行关闭，
      // 不得阻塞后续初始化；非 TT 宿主与版本读取失败都按 fail-open 不打扰。
      void notifyAcuTauriVersionIfOutdated_ACU();

      loadSettings_ACU();
      installChronicleAutoCompression_ACU();
      // 注册插件保存后的 checkpoint 保管库同步（删楼恢复的影子基线）。
      installCheckpointDeleteGuard_ACU();
      // TT 帧架构：续写基线跟随表格 checkpoint 落层 + 删楼恢复适配（与删楼守卫并列，函数幂等）。
      installMaterialCheckpointScheduler_ACU();
      // 大聊天存盘合并：填表运行中暂缓的全量存盘，页面转入后台（手机）/ 关闭时立即补存。
      installChatSavePageHideFlush_ACU();
      registerPostChatSaveListener_ACU(persisted => { if (persisted) settlePlotDraft_ACU(); });
      // Register the bridge before generation events are subscribed. Runtime
      // migration remains page-owned so no chat persistence is touched at startup.
      getContinuationRuntime_ACU();
      if (
        SillyTavern_API_ACU &&
        SillyTavern_API_ACU.eventSource &&
        typeof SillyTavern_API_ACU.eventSource.on === 'function' &&
        SillyTavern_API_ACU.eventTypes
      ) {
        const notifyCompletion = (message: string) => showToastr_ACU('warning', message, '数据库');
        const completionCompatibility = installHostCompletionCompatibility_ACU(
          SillyTavern_API_ACU,
          (message, abort, stopQueue) => {
            abort?.(true);
            if (!abort || stopQueue) stopHostGeneration_ACU();
            markStoppedSendForRetry_ACU();
            if (message) notifyCompletion(message);
          },
          notifyCompletion,
        );
        // [调试] 检查可用的事件类型
        logDebug_ACU('[提示词模板] 可用的事件类型:', Object.keys(SillyTavern_API_ACU.eventTypes));
        
        // [提示词模板] 监听 CHAT_COMPLETION_SETTINGS_READY 事件，使用 makeLast 确保在 st-prompt-template 之后执行
        if (SillyTavern_API_ACU.eventTypes.CHAT_COMPLETION_SETTINGS_READY) {
          // 检查是否有 makeLast 方法
          if (typeof SillyTavern_API_ACU.eventSource.makeLast === 'function') {
            SillyTavern_API_ACU.eventSource.makeLast(
              SillyTavern_API_ACU.eventTypes.CHAT_COMPLETION_SETTINGS_READY,
              handleChatCompletionReady_ACU
            );
            logDebug_ACU('[提示词模板] 已注册 CHAT_COMPLETION_SETTINGS_READY 事件监听（makeLast）');
          } else {
            // 如果没有 makeLast，使用普通 on
            SillyTavern_API_ACU.eventSource.on(
              SillyTavern_API_ACU.eventTypes.CHAT_COMPLETION_SETTINGS_READY,
              handleChatCompletionReady_ACU
            );
            logDebug_ACU('[提示词模板] 已注册 CHAT_COMPLETION_SETTINGS_READY 事件监听（on）');
          }
        }
        
        // 与其余注册一致的 eventTypes 存在性守卫（eventSource/eventTypes 整体缺失已有外层守卫）。
        if (SillyTavern_API_ACU.eventTypes.CHAT_CHANGED) {
          initializeChatDeletionGuard_ACU();
          SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes.CHAT_CHANGED, (chatFileName: string) => {
            // 同步标记：宿主载入聊天时收起停止按钮派发的无配对 ENDED 只立新聊天基线，不误开自动链
            markChatChangedForEndedGate_ACU();
            // 宿主删除打开中的聊天时先切走、再发删除事件：此刻同步记下刚关掉的聊天
            noteChatSwitchForDeletionGuard_ACU();
            discardCoalescedChatSaveOnChatChange_ACU();
            chatChangeEpoch_ACU += 1;
            completionCompatibility?.clear();
            void handleChatChangedEvent_ACU(chatFileName);
          });
        }

        const handleChatDeletedForResurrection_ACU = (deletedChatName: unknown): void => {
          const candidate = takeDeletedOpenChatCandidate_ACU(String(deletedChatName ?? '').trim());
          if (!candidate) return;
          setTimeout(() => {
            void checkDeletedChatResurrection_ACU(candidate).then(outcome => {
              if (outcome === 'present') {
                showToastr_ACU('warning', `删除后仍发现同名聊天「${candidate.name}」，可能是存盘时被写回。请核对聊天内容后再决定是否删除。`, '数据库');
              } else if (outcome === 'unknown') {
                logWarn_ACU(`[删除聊天] 「${candidate.name}」聊天列表读取不全，未核对。`);
              }
            }).catch((error: any) => {
              logWarn_ACU('[删除聊天] 核对被删聊天是否被写回失败:', error?.message || error);
            });
          }, 2000);
        };

        // P7：聊天被删除时清理其向量外置存档 / IDB 缓存 / flush 任务。
        // 延迟 5s 执行：等宿主完成删除后的状态收敛（characters[].chats、当前聊天切换）再枚举校验。
        // 保护期内新写的文件第一次删不掉，保护期过后（留 60s 余量）再清一次；
        // 清理本身每次重新核对存活聊天，重复执行无副作用。
        const handleChatDeletedForVectorCleanup_ACU = (deletedChatName: unknown): void => {
          const name = String(deletedChatName || '').trim();
          if (!name) return;
          const runCleanup = (): void => {
            void cleanupSummaryVectorIndexForDeletedChat_ACU(name).then(result => {
              if (result?.retryAfterGrace) setTimeout(retryCleanup, SUMMARY_VECTOR_INDEX_SAFE_GC_GRACE_PERIOD_MS_ACU + 60_000);
            }).catch(logCleanupError);
          };
          const logCleanupError = (error: any) => {
            logWarn_ACU('[交火向量索引] 聊天删除清理失败（将由孤儿清扫兜底）:', error?.message || error);
          };
          const retryCleanup = () => { void cleanupSummaryVectorIndexForDeletedChat_ACU(name).catch(logCleanupError); };
          setTimeout(runCleanup, 5000);
        };
        if (SillyTavern_API_ACU.eventTypes.CHAT_DELETED) {
          SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes.CHAT_DELETED, (deletedChatName: unknown) => {
            handleChatDeletedForResurrection_ACU(deletedChatName);
            handleChatDeletedForVectorCleanup_ACU(deletedChatName);
          });
          logDebug_ACU('[交火向量索引] 已注册 CHAT_DELETED 向量清理监听');
        }
        // GROUP_CHAT_DELETED 在本地 eventTypes 类型声明快照中缺失（运行时存在），用索引访问。
        const groupChatDeletedEventType = (SillyTavern_API_ACU.eventTypes as Record<string, string>)['GROUP_CHAT_DELETED'];
        if (groupChatDeletedEventType) {
          SillyTavern_API_ACU.eventSource.on(groupChatDeletedEventType, handleChatDeletedForVectorCleanup_ACU);
          logDebug_ACU('[交火向量索引] 已注册 GROUP_CHAT_DELETED 向量清理监听');
        }
        // P7：启动 60s 后执行孤儿清扫（内部 localStorage 节流 24h），
        // 兜住插件未加载期间被删除的聊天遗留的向量存档。
        setTimeout(() => {
          void sweepOrphanSummaryVectorIndexFiles_ACU().catch((error: any) => {
            logWarn_ACU('[交火向量索引] 孤儿清扫失败:', error?.message || error);
          });
        }, 60_000);

        // [触发门控] 记录“用户真实发送”的消息ID，用于剧情推进触发判定
        if (SillyTavern_API_ACU.eventTypes.MESSAGE_SENT) {
          SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes.MESSAGE_SENT, (messageId: any) => {
            try {
              recordLastUserSend_ACU(messageId);
            } catch (e) {}
          });
        }

        // [触发门控] 捕捉“用户发送意图”：使用 capture 钩子，确保先于酒馆自身发送逻辑执行
        installSendIntentCaptureHooks_ACU();

        // [触发门控] 记录最近一次生成的上下文（用于过滤 quiet/后台生成导致的误触发）
        if (SillyTavern_API_ACU.eventTypes.GENERATION_STARTED) {
          SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes.GENERATION_STARTED, (type: any, params: any, dryRun: any) => {
            try {
              // 终止只作用于当次填表。新一轮宿主生成必须清掉残留，否则评估闸永久 user_aborted。
              _set_wasStoppedByUser_ACU(false);
              // [配对零产出证据] STARTED 时刻冻结 AI 楼扩展签名（与 ENDED 的 chatAtCapture 同源：SillyTavern_API_ACU?.chat），
              // 随上下文带到 ENDED 配对路径判定；读取失败传 undefined（下游按无证据放行）。
              // quiet/dryRun/续写桥逻辑一字不动。
              let preSignature: AiFloorSignatureEx_ACU | undefined;
              try {
                preSignature = toAiFloorSignatureEx_ACU(scanAiFloorSignature_ACU(SillyTavern_API_ACU?.chat));
              } catch {
                preSignature = undefined;
              }
              const quietLike = isQuietLikeGeneration_ACU(type, params);
              // 新一轮正文生成会重写 / 追加楼层：上一轮还在排队（防抖、等 MVU、等楼层落地）的自动填表与
              // 正文替换不能再对着旧楼层或没写完的新回复跑（移植上游 2657754a + f874c888）。
              // quiet / dryRun / 插件自动触发的生成不动正文，不作废。
              if (!dryRun && !quietLike && !params?.automatic_trigger) {
                cancelPendingAutoTasks_ACU('generation_started');
                foregroundTurnStopped_ACU = false;
                regenerateAwaitingDeletion_ACU = type === 'regenerate';
              }
              const context = recordGenerationContext_ACU(type, params, dryRun, preSignature);
              bindContinuationInternalAiGenerationStarted_ACU(context.seq);
              // 宿主的 GENERATION_STARTED 通常在发送点击返回后的微任务里才送达，同步配对必然错过；
              // 对非 quiet/非 dryRun/非自动触发的生成开放宽松认领（spv8.9.2 状态法），桥内部只在
              // 存在未绑定序列号的等待轮时才会认领。
              // TT 2.3.0：Agent 断点续连以 { agentResume: true, runId } 作为第三参派发 STARTED，
              // 形态上不含 automatic_trigger/quiet_prompt，会被误判成「普通前台生成」而吃宽松认领。
              // 它不是本轮用户生成，不许被续写桥认领。
              const agentResume = params?.agentResume === true;
              getContinuationHostGenerationBridge_ACU()?.onGenerationStarted(context.seq, {
                allowOrdinaryLooseClaim: !dryRun && !quietLike && !params?.automatic_trigger && !agentResume,
                automaticTrigger: Boolean(params?.automatic_trigger),
                quietLike,
                dryRun: Boolean(dryRun),
              });
            } catch (e) {}
          });
        }
        if (SillyTavern_API_ACU.eventTypes.GENERATION_STOPPED) {
          SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes.GENERATION_STOPPED, () => {
            try {
              // TT 的 GENERATION_STOPPED 是本轮停止事实：立即使已排队的旧自动填表回调失效。
              // 本库自己停掉的（召回 / 规划失败）不算用户终止，不连带掐掉在跑的填表。
              const selfInitiated = Date.now() - selfHostStopAt_ACU <= SELF_HOST_STOP_WINDOW_MS_ACU;
              selfHostStopAt_ACU = 0;
              if (!selfInitiated) _set_wasStoppedByUser_ACU(true);
              hostGenerationStopSeq_ACU += 1;
              const discarded = discardLatestGenerationContext_ACU();
              // 停掉的是后台 quiet / dryRun 生成时与正文轮次无关；上下文已被 ENDED 消费（拿不到）时按正文停止处理。
              const stoppedBackground = !!discarded
                && (discarded.dryRun || isQuietLikeGeneration_ACU(discarded.type, discarded.params));
              if (!stoppedBackground) {
                if (!selfInitiated) activePlotRequest_ACU?.abort();
                foregroundTurnStopped_ACU = true;
                regenerateAwaitingDeletion_ACU = false;
                cancelPendingAutoTasks_ACU('generation_stopped');
              }
              // 被中止的生成不会再有 GENERATION_ENDED；通知桥把等待中的续写轮转为可重试，避免卡死。
              void getContinuationHostGenerationBridge_ACU()?.onGenerationStopped(discarded?.seq);
            } catch (e) {}
          });
        }
        if (SillyTavern_API_ACU.eventTypes.GENERATION_ENDED) {
            const onGenerationEnded = (message_id: any) => {
                logDebug_ACU(`ACU GENERATION_ENDED event for message_id: ${message_id}`);
                const chatAtCapture = SillyTavern_API_ACU?.chat || [];
                // 开头单次扫描产出本事件所需的全部楼层量（宽档签名 + 最新 AI 楼 mes + 窄档楼数）。
                // 旧实现对同一条 chat 重复全量扫描 3~4 趟（两次 filter 拷贝 + 两次逆扫 + sha256）。
                // 本函数从读到派发全程同步无 await，chat 数组在这段时间内不会被改写，
                // 因此一次扫描的产物可被下面全部分支复用（含放行后的诊断读数）。
                const floorScan_ACU = scanAiFloorSignature_ACU(chatAtCapture);
                let endedSignatureEx: AiFloorSignatureEx_ACU | undefined;
                try {
                    endedSignatureEx = toAiFloorSignatureEx_ACU(floorScan_ACU);
                } catch {
                    endedSignatureEx = undefined;
                }
                const generationEndMatch = resolveGenerationContextForEnded_ACU(endedSignatureEx);
                if (generationEndMatch.status === 'ambiguous') {
                    // TT 的 ENDED 无 generation id；并发时不能把 quiet/普通上下文按 LIFO 硬配。
                    // 歧义事件不交给 continuation 桥或普通自动链，防止 quiet 触发前台链路。
                    logDebug_ACU(`ACU GENERATION_ENDED 配对歧义，fail closed: message_id=${message_id}`);
                    return;
                }
                const generationContext = generationEndMatch.context;
                const internalRequest = consumeContinuationInternalAiGenerationEnded_ACU(generationContext?.seq);
                if (internalRequest) {
                  logDebug_ACU(`ACU 忽略 continuation 内部 ${internalRequest.source} GENERATION_ENDED: ${internalRequest.requestId}`);
                  return;
                }
                const continuationBridge = getContinuationHostGenerationBridge_ACU();
                // 认领事件按"会不会产生正文楼层"分类：quiet/dryRun/自动触发/Agent 断点续连的生成不许走普通宽松认领，
                // 否则会误杀等待中的续写轮。分类结果直接交给桥，桥再据此决定普通认领与
                // 「自己发起的那一次交火重试」认领（见 host-generation-bridge 的 localRetryClaim）。
                const quietLike = generationContext ? isQuietLikeGeneration_ACU(generationContext.type, generationContext.params) : false;
                const automaticTrigger = Boolean(generationContext?.params?.automatic_trigger);
                const agentResume = generationContext?.params?.agentResume === true;
                if (!quietLike && !automaticTrigger && !agentResume && !generationContext?.dryRun) regenerateAwaitingDeletion_ACU = false;
                const continuationEventContext = {
                  allowOrdinaryLooseClaim: !generationContext || (!generationContext.dryRun && !quietLike && !automaticTrigger && !agentResume),
                  automaticTrigger,
                  quietLike,
                  dryRun: Boolean(generationContext?.dryRun),
                };
                if (continuationBridge?.claimsGenerationEnded(generationContext?.seq, continuationEventContext)) {
                  // 桥只负责续写轮次的归属确认/循环标签校验/自动续下一轮，不再短路后续管线：
                  // 填表与正文优化由下方常规意图派发按各自的判定独立触发（解耦，见 spv 讨论）。
                  // 桥因标签缺失删楼重试时，常规管线的楼层解析（唯一候选 + 有界物化等待）与
                  // evaluateNewMessageAction 的 resolved_message_not_ai 防御会自然跳过该楼。
                  void continuationBridge.onGenerationEnded(message_id, generationContext?.seq, continuationEventContext);
                }
                // [触发修复] 原子捕获完整意图快照：事件参数只作为锚点，不承诺是 AI 数组下标。
                // makeFirst 可能早于宿主把本轮 AI 回复追加进 chat，因此必须记录捕获时边界，
                // 由 resolveGeneratedAiMessageIndex_ACU 在防抖回调中按唯一候选规则解析。
                const eventMessageId = typeof message_id === 'number' && Number.isInteger(message_id)
                  ? message_id
                  : undefined;
                const autoFillIntent = eventMessageId !== undefined
                  ? {
                      eventMessageId,
                      chatKey: currentChatFileIdentifier_ACU,
                      isolationKey: getCurrentIsolationKey_ACU(),
                      capturedAt: Date.now(),
                      capturedChatLength: chatAtCapture.length,
                      capturedAiFloorCount: floorScan_ACU.aiModelOutputCount,
                      // 已配对时必须携带该轮自己的 seq；并发下不能用全局最新 seq 冒充较早 ENDED。
                      generationSeq: generationContext?.seq ?? (generationGate_ACU.generationSeq > 0 ? generationGate_ACU.generationSeq : undefined),
                      // [配对零产出证据] 仅配对携带 STARTED 时刻的扩展签名；无配对时为 undefined，下游直接放行。
                      preSignature: generationContext?.preSignature ?? undefined,
                  }
                  : undefined;
                // [152 收紧] 「新 AI 楼证据」签名：本事件时刻的 AI 楼数 + 最新 AI 楼 message_id（含 narrator，
                // 与 auto-fill-echo-guard 同口径）。聊天数组在这里读一次，交给门控自行决定无配对假 ended 的去留。
                const endedFloorSignature_ACU = floorScan_ACU.signature;
                if (foregroundTurnStopped_ACU) {
                  logDebug_ACU('ACU: Skip auto table update: 本轮正文已被停止。');
                  logAutoFillSkip_ACU('generation_stopped', {
                    eventType: 'GENERATION_ENDED',
                    messageId: message_id,
                    eventMessageId: message_id,
                    chatKey: currentChatFileIdentifier_ACU,
                    isolationKey: getCurrentIsolationKey_ACU(),
                  });
                } else if (shouldProcessAutoTableUpdateForGenerationEnded_ACU(generationContext, endedFloorSignature_ACU)) {
                  handleNewMessageDebounced_ACU('GENERATION_ENDED', autoFillIntent);
                } else if (generationContext) {
                  // 只有拿到配对上下文时「quiet/dryRun/自动触发」这条诊断才成立；
                  // 无配对 ended 的丢弃已由门控按 unpaired_ended_no_new_output 记录，不再重复报因。
                  logDebug_ACU('ACU: Skip auto table update due to quiet/background generation.');
                  logAutoFillSkip_ACU('quiet_or_background_generation', {
                    eventType: 'GENERATION_ENDED',
                    messageId: message_id,
                    eventMessageId: message_id,
                    chatKey: currentChatFileIdentifier_ACU,
                    isolationKey: getCurrentIsolationKey_ACU(),
                    capturedChatLength: chatAtCapture.length,
                    capturedAiFloorCount: floorScan_ACU.aiModelOutputCount,
                    lastGenerationType: generationGate_ACU.lastGeneration?.type,
                  });
                }

                // [剧情推进] 保存Plot到消息和循环检测
                // savePlotToLatestMessage_ACU(); // Moved to runOptimizationLogic_ACU
            };
            if (typeof SillyTavern_API_ACU.eventSource.makeFirst === 'function') {
              SillyTavern_API_ACU.eventSource.makeFirst(SillyTavern_API_ACU.eventTypes.GENERATION_ENDED, onGenerationEnded);
            } else {
              SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes.GENERATION_ENDED, onGenerationEnded);
            }
        }

        // 接入 MVU 的额外模型解析事件：
        // · started/ended 喂给延后闸门，本库自动填表 + 正文替换要等解析结束后再跑（见 service/runtime/mvu-analysis-gate）；
        // · 解析结束时若本楼已被本库处理过（MVU 手动重试场景），清掉该楼 W1/W3 判重记录并再跑一轮——
        //   重跑走的就是 handleNewMessageDebounced_ACU 这个统一入口，因此同样受闸门约束（又有解析在飞则再等）。
        // 事件通道与宿主 eventSource 同一总线；MVU 未装时闸门同步放行、本接线不产生任何行为差。
        attachMvuAnalysisGate_ACU({
          eventSource: SillyTavern_API_ACU.eventSource,
          requestRerun: () => { void handleNewMessageDebounced_ACU('MVU_ANALYSIS_ENDED'); },
        });

        // [剧情推进] 拦截用户输入进行剧情规划
        if (SillyTavern_API_ACU.eventTypes.GENERATION_AFTER_COMMANDS) {
          SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes.GENERATION_AFTER_COMMANDS, async (type: any, params: any, dryRun: any) => {
            // [外层兜底] 回调体内多处 await（seed/策略编排）此前无外层 try，任一抛错即产生未处理 rejection；
            // 整包 try/catch 记 warn 后按原始生成继续，内层已有 try/catch 一律不动。
            try {
            // 前置过滤（纯 UI/宿主层判断）
            if (params?._qrf_processed_by_hook) return;
            // 租约在任何 await 之前捕获：等待期间的停止 / 切聊天也要算进来
            const sendLease = captureSendLease_ACU();
            const completionTurn = !dryRun && !isQuietLikeGeneration_ACU(type, params) && params?.agentResume !== true
              ? completionCompatibility?.begin(type, sendLease.isActive)
              : undefined;
            const completionModeChanged = completionTurn?.modeChanged;
            const sendIsActive = () => sendLease.isActive() && !completionModeChanged?.();
            const shouldProcessSummaryVectorIndex = shouldProcessSummaryVectorIndexForGeneration_ACU(type, params, dryRun);
            // 决策召回「单独召回」占用剧情推进的发送前规划位（写回本轮输入、伪装、中止恢复同一套），
            // 此时剧情推进暂停、开关不动；「替换剧情推进的任务」时这里不接管，由剧情推进照常运行。
            const shouldProcessDecisionRecall = shouldProcessDecisionRecallForGeneration_ACU(type, params, dryRun);
            const shouldProcessPlot = shouldProcessDecisionRecall || shouldProcessPlotForGeneration_ACU(type, params, dryRun);
            const runPlanning_ACU = shouldProcessDecisionRecall ? runDecisionRecallWithUI_ACU : runOptimizationLogicWithUI_ACU;
            const planningNotice_ACU = !shouldProcessDecisionRecall ? PLOT_PENDING_NOTICE_ACU
              : settings_ACU?.decisionRecallSettings?.engine === 'local'
                ? { title: '本地召回', message: '正在本地挑选相关纪要。' }
                : DECISION_RECALL_PENDING_NOTICE_ACU;
            // 「重新生成」是否在重试本库刚停掉的那次发送（门控已据此放行召回与规划）；任何一次用户发送都消费掉标记
            const retryOfStoppedSend = isRetryOfStoppedSend_ACU(type);
            if (!dryRun && !params?.automatic_trigger && !isQuietLikeGeneration_ACU(type, params)) {
              clearStoppedSendRetry_ACU();
            }
            const plotScope_ACU = shouldProcessPlot ? capturePlotRuntimeScope_ACU() : null;
            const plotScopeStillCurrent_ACU = (): boolean => {
              if (completionModeChanged?.()) return false;
              if (!plotScope_ACU) return true;
              const currentScope = capturePlotRuntimeScope_ACU();
              if (plotScope_ACU.reliable && currentScope.reliable) {
                return isSamePlotRuntimeScope_ACU(plotScope_ACU, currentScope);
              }
              return plotScope_ACU.chatId === currentScope.chatId
                && plotScope_ACU.characterId === currentScope.characterId
                && plotScope_ACU.isolationKey === currentScope.isolationKey;
            };
            const shouldEnsureInitialSeed = !dryRun
              && type !== 'regenerate'
              && !params?.automatic_trigger
              && !isQuietLikeGeneration_ACU(type, params)
              && (isRecentUserSendIntent_ACU() || shouldProcessSummaryVectorIndex || shouldProcessPlot);
            if (shouldEnsureInitialSeed) {
              await ensureInitialSeedCheckpointBeforeGeneration_ACU('generation_after_commands_before_ai', { allowPendingFirstUserMessage: true });
            }
            if (completionModeChanged?.()) return;
            if (!shouldProcessSummaryVectorIndex && !shouldProcessPlot) return;
            // [伪装发送·可选项] 默认关闭，用户在剧情页显式开启才生效。召回与剧情推进共用
            // 同一个伪装实例：召回开始即渲染伪装楼层并清空发送框，进入剧情推进只切换拦截提示；
            // 本 try 的任何 return/throw 都经 finally 把文本交还发送框，宿主随后按原生流程入楼并生成。
            const chatAtStart = SillyTavern_API_ACU.chat;
            const lastAtStart = chatAtStart?.length ? (chatAtStart as any)[chatAtStart.length - 1] : null;
            const plotHistoryBoundary = { length: chatAtStart?.length ?? 0, tail: lastAtStart };
            const pendingTextInBox = String(getSendTextareaValue_ACU() || '');
            const pendingDisguiseEnabled = settings_ACU?.plotSettings?.pendingDisguiseEnabled === true;
            let disguise: PlotPendingDisguiseHandle_ACU | null = null;
            let textForHost = pendingTextInBox;
            try {
            if (shouldProcessSummaryVectorIndex) {
              try {
                // 「继续」类发送末楼是 AI 楼且发送框为空时兜底取宿主 params.prompt——它可能是
                // 整段格式化提示词（文本补全后端可达数万字符）甚至非字符串，直接当用户输入向量化会
                // 失真并白烧 token。只接受字符串形态并截尾 500 字符，否则视为无用户输入（走 empty_user_input 跳过）。
                const promptFallbackText = typeof params?.prompt === 'string' ? params.prompt.slice(-500) : '';
                const lastUserText = lastAtStart?.is_user
                  ? String(lastAtStart.mes || '')
                  : String(pendingTextInBox || promptFallbackText);
                if (shouldBeginPlotPendingDisguise_ACU({
                  disguiseEnabled: pendingDisguiseEnabled,
                  generationType: type,
                  lastIsUserFloor: lastAtStart?.is_user === true,
                  text: pendingTextInBox,
                })) {
                  disguise = beginPlotPendingDisguise_ACU(pendingTextInBox, { notice: SUMMARY_RECALL_PENDING_NOTICE_ACU });
                }
                const summaryVectorResult = await processSummaryVectorIndexBeforeGenerationWithUI_ACU({
                  userInput: lastUserText, source: 'generation_after_commands', isActive: sendIsActive,
                });
                logDebug_ACU(`[交火模式纪要索引] GENERATION_AFTER_COMMANDS 发送前处理完成：success=${summaryVectorResult.success}, skipped=${summaryVectorResult.skipped === true}, reason=${summaryVectorResult.reason || 'none'}, keywords=${summaryVectorResult.keywordCount ?? 0}, injected=${summaryVectorResult.injectedCount ?? 0}`);
                if (completionModeChanged?.()) return;
                if (!sendLease.isActive()) {
                  stopSendAfterLostLease_ACU(sendLease);
                  return;
                }
                if (isSummaryVectorRecallFailure_ACU(summaryVectorResult)) {
                  // 宁可不发，也不带着残缺的记忆发（移植上游 2adf068b）；用户楼保留，「重新生成」会补跑召回与规划
                  logWarn_ACU(`[交火模式纪要索引] 发送前召回失败（${summaryVectorResult.reason || 'unknown'}），本次生成已停止。`);
                  stopHostGeneration_ACU();
                  markStoppedSendForRetry_ACU();
                  showToastr_ACU('error', SUMMARY_RECALL_FAILED_STOP_NOTICE_ACU, '交火召回失败');
                  return;
                }
              } catch (error) {
                if (completionModeChanged?.()) return;
                if (!sendLease.isActive()) {
                  stopSendAfterLostLease_ACU(sendLease);
                  return;
                }
                logWarn_ACU('[交火模式纪要索引] 发送前召回失败，本次生成已停止:', error);
                stopHostGeneration_ACU();
                markStoppedSendForRetry_ACU();
                showToastr_ACU('error', SUMMARY_RECALL_FAILED_STOP_NOTICE_ACU, '交火召回失败');
                return;
              }
            }
            if (!shouldProcessPlot) return;
            if ((type === 'regenerate' && !retryOfStoppedSend) || isProcessing_Plot_ACU) return;

            const chat = SillyTavern_API_ACU.chat;
            if (!chat || chat.length === 0) return;

            // ── 策略1：已有用户消息 ──
            const lastMessageIndex = chat.length - 1;
            const lastMessage = chat[lastMessageIndex];

            // [重构] 调用 service 层策略1编排
            if (!plotScopeStillCurrent_ACU()) {
              logWarn_ACU('[剧情推进] GENERATION_AFTER_COMMANDS 作用域已变化，放弃策略1结果写回');
              return;
            }

            const s1 = await orchestrateAfterCommandsStrategy1_ACU(
              lastMessage,
              lastMessageIndex,
              runPlanning_ACU,
              { runtimeScope: plotScope_ACU, isCurrent: sendIsActive, signal: completionTurn?.signal },
            );

            if (!plotScopeStillCurrent_ACU()) {
              logWarn_ACU('[剧情推进] GENERATION_AFTER_COMMANDS 作用域已变化，放弃策略1结果写回');
              return;
            }

            if (s1.action !== 'no_match') {
              // 策略1匹配，根据结果做 UI 操作
              switch (s1.action) {
                case 'failed':
                case 'aborted': {
                  // 规划失败（重试耗尽或其它失败）与手动中止同口径中断：停生成、删刚建的用户楼、恢复输入框。
                  // failed 必带 apiRetriesExhausted 或 blocked（编排器保证），裸 failed 不处理。
                  const interrupted = s1.action === 'aborted' ? !!s1.manual : (s1.apiRetriesExhausted === true || s1.blocked === true);
                  if (interrupted) {
                    stopHostGeneration_ACU();
                    // 删除刚创建的用户消息
                    try {
                      const chatNow = SillyTavern_API_ACU.chat;
                      const lastNow = chatNow?.length ? chatNow[chatNow.length - 1] : null;
                      if (lastNow === lastMessage && lastNow?.is_user && String(lastNow.mes || '') === String(s1.originalMessage || '')) {
                        if (typeof SillyTavern_API_ACU.deleteLastMessage === 'function') await SillyTavern_API_ACU.deleteLastMessage();
                        else if ((window as any).SillyTavern?.deleteLastMessage) await (window as any).SillyTavern.deleteLastMessage();
                      }
                    } catch (e) {}
                    // 恢复输入框（failed 无 restoreText 时用 originalMessage，编排器已回填；
                    // 伪装激活时经 finally 的 release 统一交还，直接写框会被覆盖导致文本丢失）
                    const restore = s1.restoreText || (s1.action === 'failed' ? s1.originalMessage : '') || '';
                    if (disguise) textForHost = restore;
                    else try { setSendTextareaValue_ACU(restore); } catch (e) {}
                  }
                  break;
                }

                case 'planned':
                  // 写回 params 和消息对象
                  params.prompt = s1.finalMessage;
                  lastMessage.mes = s1.finalMessage;
                  // 由聊天网关处理宿主事件缺失时的回退。
                  emitMessageUpdated_ACU(lastMessageIndex);
                  // 伪装激活时发送框已清空且由 release 交还：仅当原文仍是交还文本时才清（与无伪装语义一致）。
                  if (disguise) {
                    if (disguise.originalText === s1.originalMessage) textForHost = '';
                  } else if (getSendTextareaValue_ACU() === s1.originalMessage) setSendTextareaValue_ACU('');
                  break;

                // 'skipped' — 不做额外操作
              }
              return; // 策略1匹配，不再执行策略2
            }

            // ── 策略2：输入框文本 ──
            // shouldProcessPlot 是本次 GENERATION_AFTER_COMMANDS 事件开始时捕获的授权。
            // 交火召回可能耗时超过 USER_SEND_TRIGGER_TTL_MS_ACU；这里不能再用 TTL 二次否决，
            // 否则会出现“交火已覆盖纪要索引，但剧情推进被跳过并直接正文生成”的断链。
            if (!shouldProcessPlot && !isRecentUserSendIntent_ACU()) return;
            // 召回未伪装时策略2入口再给一次机会；召回已伪装则只切换拦截提示，共用同一实例。
            const textInBox = disguise ? disguise.originalText : getSendTextareaValue_ACU();
            if (!disguise && shouldBeginPlotPendingDisguise_ACU({
              disguiseEnabled: pendingDisguiseEnabled,
              generationType: type,
              lastIsUserFloor: lastAtStart?.is_user === true,
              text: textInBox,
            })) {
              disguise = beginPlotPendingDisguise_ACU(String(textInBox || ''), { notice: planningNotice_ACU });
            } else if (disguise) {
              disguise.setNotice(planningNotice_ACU);
            }

            // [重构] 调用 service 层策略2编排
            if (!plotScopeStillCurrent_ACU()) {
              logWarn_ACU('[剧情推进] GENERATION_AFTER_COMMANDS 作用域已变化，放弃策略2结果写回');
              return;
            }
            const s2 = await orchestrateAfterCommandsStrategy2_ACU(
              String(textInBox || ''),
              runPlanning_ACU,
              { runtimeScope: plotScope_ACU, isCurrent: sendIsActive, signal: completionTurn?.signal,
                plotHistoryBoundary },
            );

            if (!plotScopeStillCurrent_ACU()) {
              logWarn_ACU('[剧情推进] GENERATION_AFTER_COMMANDS 作用域已变化，放弃策略2结果写回');
              return;
            }

            switch (s2.action) {
              case 'failed':
              case 'aborted': {
                // 规划失败（重试耗尽或其它失败）与手动中止同口径：停掉本轮生成（S2 楼层未建，输入框原文保留供重试）。
                // 停止信号只截停已开始的生成。宿主仍可能按输入框内容发送。
                if (s2.manual || s2.apiRetriesExhausted === true || s2.blocked === true) {
                  stopHostGeneration_ACU();
                  // 宿主随后仍会按输入框入楼（无发送门控）：标记给「重新生成」补跑规划
                  markStoppedSendForRetry_ACU();
                }
                break;
              }

              case 'planned':
                // 伪装接管时发送框写入由 finally 的 release 统一交还，避免双写；
                // 未伪装保持原行为（直接写框 + params.prompt）。
                textForHost = s2.finalMessage!;
                if (!disguise) setSendTextareaValue_ACU(s2.finalMessage!);
                try { params.prompt = s2.finalMessage; } catch (e) {}
                break;
            }

            // 消费掉本次发送意图
            generationGate_ACU.lastUserSendIntentAt = 0;
            } finally {
              // 任何路径（成功/跳过/失败/中止/作用域变化提前 return）都把文本交还发送框，
              // 未伪装时 release 为 no-op（disguise 为 null）。
              disguise?.release(textForHost);
            }
            } catch (afterCommandsOuterError_ACU) {
              logWarn_ACU('[剧情推进] GENERATION_AFTER_COMMANDS 处理失败，继续原始生成:', afterCommandsOuterError_ACU);
            }
          });
        }
        const chatModificationEvents = ['MESSAGE_DELETED', 'MESSAGE_SWIPED'] as const;
        chatModificationEvents.forEach(evName => {
            if (SillyTavern_API_ACU.eventTypes[evName as keyof typeof SillyTavern_API_ACU.eventTypes]) {
                SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes[evName as keyof typeof SillyTavern_API_ACU.eventTypes], async (data: any) => {
                    logDebug_ACU(`ACU ${evName} event detected. Triggering data reload and merge from chat history.`);
                    // 删楼或切换版本后旧任务的楼层锚点已失效，排队中的自动任务一并作废。
                    cancelPendingAutoTasks_ACU(evName === 'MESSAGE_DELETED' ? 'message_deleted' : 'message_swiped');
                    // 已发出的填表请求：目标楼层换成另一条回复的当场中止，回复回来也会被提交阶段拒收，不必再花 token。
                    const abortedFillRequests_ACU = abortTableFillRequestsWithStaleTarget_ACU();
                    if (abortedFillRequests_ACU > 0) {
                        logDebug_ACU(`[聊天变更] ${evName} 后中止了 ${abortedFillRequests_ACU} 个目标楼层已失效的在途填表请求。`);
                    }
                    // 删楼守卫：同步登记此刻在场的楼层（重新生成的流式新回复要到事件派发完才追加）。
                    if (evName === 'MESSAGE_DELETED') {
                        try { noteMessagesPresentAtDeletion_ACU(); } catch (error) { logWarn_ACU('[删楼守卫] 删楼当刻登记在场楼层失败:', error); }
                    }
                    scheduleChatMutationRefresh_ACU(evName === 'MESSAGE_DELETED' ? 'chat_modified_deleted' : 'chat_modified_swiped');
                    // 上游 #56：重新生成删掉旧回复后，宿主等本回调返回才读世界书组装正文请求；
                    // 防抖要 1.2s 后才回滚，新请求会带着被替换回复的表格结果 ⇒ 这一次当场跑完再放行。
                    if (evName === 'MESSAGE_DELETED' && regenerateAwaitingDeletion_ACU) {
                        // 宿主等删楼回调返回后才重新生成，需要在此之前撤回旧回复的表格与世界书数据。
                        regenerateAwaitingDeletion_ACU = false;
                        const startedAt = Date.now();
                        await flushChatMutationRefreshNow_ACU();
                        logDebug_ACU(`[聊天变更] 重新生成前已回滚被替换回复的表格数据并刷新世界书，耗时 ${Date.now() - startedAt}ms。`);
                    }
                });
            }
        });
        logDebug_ACU('ACU: All event listeners attached using eventSource.');
      } else {
        logWarn_ACU('ACU: Could not attach event listeners because eventSource or eventTypes are missing.');
      }
      // [新增] 移除公用的手动更新按钮，改为两个独立的手动更新按钮
      // if (typeof eventOnButton === 'function') {
      //     eventOnButton('更新数据库', handleManualUpdateCard_ACU);
      //     logDebug_ACU(
      //         "ACU: '更新数据库' button event registered with global eventOnButton.",
      //     );
      // } else {
      //     logWarn_ACU("ACU: Global eventOnButton function is not available.");
      // }
      // 修复：移除启动时的状态重置调用。现在完全依赖于SillyTavern加载后触发的第一个CHAT_CHANGED事件来初始化，避免了竞态条件。
      // [新增修复]：为了解决作为角色脚本加载时可能错过初始CHAT_CHANGED事件的问题，
      // 我们在初始化时主动获取一次当前聊天信息并进行设置。
      // 这确保了无论脚本何时加载，都能正确初始化。
      // [修复] 添加轮询重试机制：如果 chatId 暂时不可用，持续轮询直到可用
      if (SillyTavern_API_ACU && SillyTavern_API_ACU.chatId) {
          // chatId 已可用，延迟初始化。[H2/M4] 与 CHAT_CHANGED 延迟链共用同一互斥守卫入口
          scheduleInitChainRun_ACU(1000, 'initWithChatId', () => runStartupChatInit_ACU(SillyTavern_API_ACU!.chatId));
      } else {
          // chatId 暂时不可用，启动轮询重试（每200ms检查一次，最多等15秒）
          logWarn_ACU('ACU: chatId not available on initial load. Starting polling...');
          let pollCount = 0;
          const maxPolls = 75; // 200ms × 75 = 15秒
          startupChatPollTimer_ACU = setInterval(() => {
              pollCount++;
              const chatId = SillyTavern_API_ACU?.chatId;
              if (chatId) {
                  stopStartupChatPoll_ACU();
                  initializeChatDeletionGuard_ACU();
                  logDebug_ACU(`ACU: chatId became available after ${pollCount * 200}ms polling: ${chatId}`);
                  scheduleInitChainRun_ACU(0, 'chatId-polling', () => runStartupChatInit_ACU(chatId));
              } else if (pollCount >= maxPolls) {
                  stopStartupChatPoll_ACU();
                  logWarn_ACU(`ACU: chatId still not available after ${maxPolls * 200}ms polling. Waiting for CHAT_CHANGED event.`);
              }
          }, 200);
      }
    } else {
      logError_ACU('ACU: Failed to initialize. Core APIs not available on DOM ready.');
      console.error('数据库初始化失败：核心API加载失败。');
    }
  }
