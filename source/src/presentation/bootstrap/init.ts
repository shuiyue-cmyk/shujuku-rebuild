

import {
  cancelPendingChatMutationRefresh_ACU,
  scheduleChatMutationRefresh_ACU,
  flushChatMutationRefreshNow_ACU,
} from './chat-mutation-scheduler';
import {
  showToastr_ACU
} from '../theme/toast';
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
  emitMessageUpdated_ACU,
  installChatSavePageHideFlush_ACU
} from '../../data/gateways/chat-gateway';
import { scanAiFloorSignature_ACU, toAiFloorSignatureEx_ACU } from '../../service/table/auto-fill-echo-guard';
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
  noteChatSwitchForDeletionGuard_ACU,
  redeleteResurrectedChat_ACU,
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
import { attachMvuAnalysisGate_ACU } from '../../service/runtime/mvu-analysis-gate';
import {
  capturePlotRuntimeScope_ACU,
  isSamePlotRuntimeScope_ACU,
} from '../../service/runtime/plot-runtime/plot-runtime-scope';

let initChainGeneration_ACU = 0;
let initChainRunning_ACU = false;
let initChainPendingRerun_ACU: { generation: number; label: string; body: () => Promise<void> } | null = null;

function scheduleInitChainRun_ACU(delayMs: number, label: string, body: () => Promise<void>): void {
  initChainGeneration_ACU += 1;
  const scheduledGeneration = initChainGeneration_ACU;
  logDebug_ACU(`[InitChain] 排程「${label}」（代次 ${scheduledGeneration}，延迟 ${delayMs}ms）。`);
  setTimeout(() => { void runInitChainRound_ACU(scheduledGeneration, label, body); }, delayMs);
}

async function runInitChainRound_ACU(scheduledGeneration: number, label: string, body: () => Promise<void>): Promise<void> {
  if (scheduledGeneration !== initChainGeneration_ACU) {
    logDebug_ACU(`[InitChain] 「${label}」代次过期（${scheduledGeneration} ≠ 当前 ${initChainGeneration_ACU}），放弃本轮启动重建。`);
    return;
  }
  if (initChainRunning_ACU) {
    initChainPendingRerun_ACU = { generation: scheduledGeneration, label, body };
    logWarn_ACU(`[InitChain] 「${label}」到达时已有重建链在执行，登记待跑代次 ${scheduledGeneration}，运行中的链结束后补跑。`);
    return;
  }
  initChainRunning_ACU = true;
  try {
    await body();
  } catch (bodyError) {
    await recoverDelayedRebuildFailure_ACU(`[InitChain] 「${label}」重建链`, bodyError);
  } finally {
    initChainRunning_ACU = false;
    const pendingRerun = initChainPendingRerun_ACU;
    initChainPendingRerun_ACU = null;
    if (pendingRerun && pendingRerun.generation === initChainGeneration_ACU) {
      logDebug_ACU(`[InitChain] 运行中的链已结束，补跑登记的待跑代次 ${pendingRerun.generation}「${pendingRerun.label}」（仅补一次）。`);
      void runInitChainRound_ACU(pendingRerun.generation, pendingRerun.label, pendingRerun.body);
    }
  }
}

let lastDelayedRebuildRefreshOk_ACU = false;

function describeError_ACU(error: unknown): string {
  return error instanceof Error ? (error.stack || error.message) : String(error);
}

async function recoverDelayedRebuildFailure_ACU(scope: string, error: unknown): Promise<void> {
  logError_ACU(`${scope} 失败: ${describeError_ACU(error)}`);
  if (lastDelayedRebuildRefreshOk_ACU) return;
  try {
    logWarn_ACU(`${scope} 异常后尝试一次轻量恢复（refreshMergedDataAndNotifyWithUI）...`);
    await refreshMergedDataAndNotifyWithUI_ACU();
    lastDelayedRebuildRefreshOk_ACU = true;
  } catch (recoverError) {
    logError_ACU(`${scope} 轻量恢复失败（仅记录，不再重试）: ${describeError_ACU(recoverError)}`);
  }
}

async function ensureInitialSeedCheckpointBeforeGeneration_ACU(reason: string, { allowPendingFirstUserMessage = true } = {}) {
  try {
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

function clearDerivedRuntimeState_ACU(): void {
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
        if (event.isComposing || event.keyCode === 229) return;
        const key = event.key || event.code;
        if ((key === 'Enter' || key === 'NumpadEnter') && !event.shiftKey) {
          markUserSendIntent_ACU();
        }
      } catch (err) {}
    }, true);
    doc[SEND_INTENT_DOC_MARK_ACU] = true;
  } catch (e) {
  }
}

export const __installSendIntentCaptureHooksForTests_ACU = installSendIntentCaptureHooks_ACU;

function shouldAbortDelayedRebuildMidRun_ACU(scheduledChatIdentifier: string, scheduledEpoch: number | undefined, stage: string): boolean {
  if (scheduledChatIdentifier && currentChatFileIdentifier_ACU !== scheduledChatIdentifier) {
    logDebug_ACU(`ACU: Skip delayed chat rebuild mid-run at ${stage} because active chat already changed to "${currentChatFileIdentifier_ACU || '未知'}".`);
    return true;
  }
  if (scheduledEpoch !== undefined) {
    let currentEpoch_ACU: number | undefined;
    try {
      currentEpoch_ACU = getRuntimeLifecycleEpoch_ACU();
    } catch {
      currentEpoch_ACU = undefined;
    }
    if (currentEpoch_ACU !== undefined && currentEpoch_ACU !== scheduledEpoch) {
      logDebug_ACU(`ACU: Skip delayed chat rebuild mid-run at ${stage} because storage lifecycle epoch changed (chat switch/dispose during rebuild).`);
      return true;
    }
  }
  return false;
}

async function runChatChangedDelayedRebuild_ACU(chatFileName: string): Promise<void> {
  try {
    lastDelayedRebuildRefreshOk_ACU = false;
    const scheduledChatIdentifier_ACU = cleanChatName_ACU(chatFileName);
    let scheduledLifecycleEpoch_ACU: number | undefined;
    try {
      scheduledLifecycleEpoch_ACU = getRuntimeLifecycleEpoch_ACU();
    } catch {
      scheduledLifecycleEpoch_ACU = undefined;
    }

    if (scheduledChatIdentifier_ACU && currentChatFileIdentifier_ACU !== scheduledChatIdentifier_ACU) {
      logDebug_ACU(`ACU: Skip delayed chat refresh because active chat already changed to "${currentChatFileIdentifier_ACU || '未知'}".`);
      return;
    }

    if (!hasActiveChatMessages_ACU()) {
      clearRuntimeForNoActiveChat_ACU(chatFileName);
      return;
    }

    await loadAllChatMessages_ACU();
    applyTemplateScopeForCurrentChat_ACU();
    if (shouldAbortDelayedRebuildMidRun_ACU(scheduledChatIdentifier_ACU, scheduledLifecycleEpoch_ACU, 'loadAllChatMessages 后')) return;

    const refreshResult = await refreshMergedDataAndNotifyWithUI_ACU();
    lastDelayedRebuildRefreshOk_ACU = true;
    if (shouldAbortDelayedRebuildMidRun_ACU(scheduledChatIdentifier_ACU, scheduledLifecycleEpoch_ACU, 'merged refresh 后')) return;
    if (isSqliteMode()) {
      const envelope = refreshResult
        && !refreshResult.degraded
        && refreshResult.mergedData
        ? createCanonicalSnapshotEnvelope_ACU({
            data: refreshResult.mergedData,
            chatIdentity: String(currentChatFileIdentifier_ACU || ''),
            isolationKey: getCurrentIsolationKey_ACU(),
            storageMode: 'sqlite',
            lifecycleEpoch: getRuntimeLifecycleEpoch_ACU(),
            source: 'merged_refresh',
          })
        : null;
      if (envelope) {
        logDebug_ACU('[SQLite] CHAT_CHANGED: 用 canonical snapshot hydrate 内存数据库...');
        const hydrated = await hydrateStorageProviderFromSnapshot_ACU(envelope);
        if (hydrated.ok) {
          logDebug_ACU('[SQLite] CHAT_CHANGED: snapshot hydrate 完成');
        } else if (hydrated.failureCode === 'stale_load_discarded') {
          logDebug_ACU(`[SQLite] CHAT_CHANGED: snapshot 身份漂移（${hydrated.failureCode}），回退冷 reload。`);
          try {
            await reloadStorageProvider();
          } catch (e: any) {
            logError_ACU('[SQLite] CHAT_CHANGED: 冷 reload 失败:', e);
          }
        } else {
          logError_ACU(`[SQLite] CHAT_CHANGED: snapshot hydrate 失败: ${hydrated.failureCode || 'unknown'}${hydrated.error ? `: ${hydrated.error}` : ''}`);
        }
      } else {
        logDebug_ACU('[SQLite] CHAT_CHANGED: merged refresh 未产出可用 canonical（degraded/空数据），回退冷 reload。');
        try {
          await reloadStorageProvider();
        } catch (e: any) {
          logError_ACU('[SQLite] CHAT_CHANGED: 数据库重建失败:', e);
        }
      }
    }

    if (shouldAbortDelayedRebuildMidRun_ACU(scheduledChatIdentifier_ACU, scheduledLifecycleEpoch_ACU, 'snapshot hydrate 后')) return;
    const vectorCacheResult = await preloadSummaryVectorIndexCacheForCurrentChat_ACU();
    logDebug_ACU(`[交火向量索引] CHAT_CHANGED 缓存预热结果：success=${vectorCacheResult.success}, skipped=${vectorCacheResult.skipped === true}, reason=${vectorCacheResult.reason || 'none'}, chunks=${vectorCacheResult.chunkCount}, indexId=${vectorCacheResult.indexId || 'none'}`);
    if (shouldAbortDelayedRebuildMidRun_ACU(scheduledChatIdentifier_ACU, scheduledLifecycleEpoch_ACU, '向量缓存预热后')) return;
    if (shouldRebuildSummaryVectorIndexWithUI_ACU(vectorCacheResult.reason)) {
      try {
        await rebuildCurrentSummaryVectorIndexWithUI_ACU();
      } catch (rebuildError) {
        logWarn_ACU('[交火向量索引] 失效索引已删除，但普通重建路径执行失败:', rebuildError);
      }
    } else if (vectorCacheResult.success && !vectorCacheResult.skipped) {
      void rebuildOutdatedSummaryVectorIndexInBackground_ACU().catch((error: any) => {
        logWarn_ACU('[交火向量索引] 旧源文本索引后台重建异常:', error);
      });
    }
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

    try {
      captureCheckpointVaultForCurrentChat_ACU();
    } catch (vaultError: any) {
      logWarn_ACU(`[删楼守卫] CHAT_CHANGED 保管库捕获失败: ${vaultError?.message}`);
    }

    runDormantIntegrityAuditQuietly_ACU('CHAT_CHANGED');

    logDebug_ACU('ACU: Chat data reload and UI refresh triggered after chat change (Delayed).');
  } catch (error) {
    await recoverDelayedRebuildFailure_ACU('CHAT_CHANGED 延迟重建', error);
  }
}

let chatChangedHandlerSeq_ACU = 0;

async function handleChatChangedEvent_ACU(chatFileName: string): Promise<void> {
  const handlerSeq = ++chatChangedHandlerSeq_ACU;
  try {
    logDebug_ACU(`ACU CHAT_CHANGED event: ${chatFileName}`);

    abortOnChatMutation_ACU();
    abortTableFillRequestsWithStaleTarget_ACU();

    clearAutoFillDebounce_ACU();
    cancelPendingAutoTasks_ACU('chat_changed');

    const hasValidChatFileName_ACU = isValidChatFileName_ACU(chatFileName);
    if (!hasValidChatFileName_ACU && !hasActiveChatMessages_ACU()) {
      clearRuntimeForNoActiveChat_ACU(chatFileName);
      return;
    }

    if (hasValidChatFileName_ACU) {
      clearDerivedRuntimeState_ACU();
      notifyRuntimeTableCleared_ACU();
      cancelPendingChatMutationRefresh_ACU();
      if (isSqliteMode()) logDebug_ACU('[SQLite] CHAT_CHANGED: 立即销毁旧数据库实例');
    }

    await resetScriptStateForNewChat_ACU(chatFileName, { reason: 'chat_changed' });
    const agentRuntimeRevision_ACU = getAgentWorldbookRuntimeRevision_ACU();


    installSendIntentCaptureHooks_ACU();

    await loadPresetAndCleanCharacterData_ACU();
    if (handlerSeq !== chatChangedHandlerSeq_ACU) {
      logDebug_ACU(`ACU CHAT_CHANGED: ${chatFileName} 的处理期间已切到别的聊天，交给新聊天的处理排程重建。`);
      return;
    }
    void loadAgentWorldbookRuntimeControl_ACU(agentRuntimeRevision_ACU);

    logDebug_ACU('ACU: Chat changed, forcing reload of table data from new chat history.');

    scheduleInitChainRun_ACU(1200, 'CHAT_CHANGED', () => runChatChangedDelayedRebuild_ACU(chatFileName));
  } catch (error) {
    await recoverDelayedRebuildFailure_ACU('CHAT_CHANGED 处理', error);
  }
}

let mainInitializeDone_ACU = false;

let hostGenerationStopSeq_ACU = 0;
let chatChangeEpoch_ACU = 0;

interface SendLease_ACU {
  isActive: () => boolean;
  stoppedByHost: () => boolean;
}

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

let selfHostStopAt_ACU = 0;
const SELF_HOST_STOP_WINDOW_MS_ACU = 2_000;

let foregroundTurnStopped_ACU = false;
let regenerateAwaitingDeletion_ACU = false;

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

export async function runStartupChatInit_ACU(chatId: string): Promise<void> {
  lastDelayedRebuildRefreshOk_ACU = false;
  logDebug_ACU(`ACU: Initializing with current chat on load: ${chatId}`);
  await resetScriptStateForNewChat_ACU(chatId, { reason: 'startup_restore' });
  const agentRuntimeRevision_ACU = getAgentWorldbookRuntimeRevision_ACU();
  const scheduledChatIdentifier_ACU = String(currentChatFileIdentifier_ACU || '');
  const abortedMidRun = (stage: string, epoch?: number) => shouldAbortDelayedRebuildMidRun_ACU(scheduledChatIdentifier_ACU, epoch, `initWithChatId ${stage}`);
  await loadPresetAndCleanCharacterData_ACU();
  if (abortedMidRun('预设加载后')) return;
  void loadAgentWorldbookRuntimeControl_ACU(agentRuntimeRevision_ACU);
  
  await loadAllChatMessages_ACU();
  if (abortedMidRun('loadAllChatMessages 后')) return;

  const bridgeGate = await ensureNoActiveProvisionalBridgeForCurrentScope_ACU();
  if (!bridgeGate.ok) {
    logError_ACU(`[ManualCatchUpBridge] 启动恢复残留 provisional bridge 失败：${(bridgeGate as { ok: false; error: string }).error}`);
  }
  if (abortedMidRun('provisional bridge 恢复后')) return;
  let scheduledLifecycleEpoch_ACU: number | undefined;
  try {
      scheduledLifecycleEpoch_ACU = getRuntimeLifecycleEpoch_ACU();
  } catch {
      scheduledLifecycleEpoch_ACU = undefined;
  }

  const refreshResult = await refreshMergedDataAndNotifyWithUI_ACU();
  lastDelayedRebuildRefreshOk_ACU = true;
  if (abortedMidRun('merged refresh 后', scheduledLifecycleEpoch_ACU)) return;

  try {
      captureCheckpointVaultForCurrentChat_ACU();
  } catch (e: any) {
      logWarn_ACU(`[删楼守卫] initWithChatId 保管库捕获失败: ${e?.message}`);
  }

  runDormantIntegrityAuditQuietly_ACU('initWithChatId');

  if (isSqliteMode()) {
      const envelope = refreshResult
          && !refreshResult.degraded
          && refreshResult.mergedData
          ? createCanonicalSnapshotEnvelope_ACU({
              data: refreshResult.mergedData,
              chatIdentity: String(currentChatFileIdentifier_ACU || ''),
              isolationKey: getCurrentIsolationKey_ACU(),
              storageMode: 'sqlite',
              lifecycleEpoch: getRuntimeLifecycleEpoch_ACU(),
              source: 'merged_refresh',
          })
          : null;
      if (envelope) {
          logDebug_ACU('[SQLite] initWithChatId: 用 canonical snapshot hydrate 内存数据库...');
          const hydrated = await hydrateStorageProviderFromSnapshot_ACU(envelope);
          if (hydrated.ok) {
              logDebug_ACU('[SQLite] initWithChatId: snapshot hydrate 完成');
          } else if (hydrated.failureCode === 'stale_load_discarded') {
              logDebug_ACU('[SQLite] initWithChatId: snapshot 身份漂移，回退冷 reload。');
              try {
                  await reloadStorageProvider();
              } catch (e: any) {
                  logError_ACU('[SQLite] initWithChatId: 冷 reload 失败:', e);
              }
          } else {
              logError_ACU(`[SQLite] initWithChatId: snapshot hydrate 失败: ${hydrated.failureCode || 'unknown'}${hydrated.error ? `: ${hydrated.error}` : ''}`);
          }
      } else {
          logDebug_ACU('[SQLite] initWithChatId: merged refresh 未产出可用 canonical（degraded/空数据），回退冷 reload。');
          try {
              await reloadStorageProvider();
          } catch (e: any) {
              logError_ACU('[SQLite] initWithChatId: 数据库初始化失败:', e);
          }
      }
  }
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
      void notifyAcuTauriVersionIfOutdated_ACU();

      loadSettings_ACU();
      installChronicleAutoCompression_ACU();
      installCheckpointDeleteGuard_ACU();
      installMaterialCheckpointScheduler_ACU();
      installChatSavePageHideFlush_ACU();
      getContinuationRuntime_ACU();
      if (
        SillyTavern_API_ACU &&
        SillyTavern_API_ACU.eventSource &&
        typeof SillyTavern_API_ACU.eventSource.on === 'function' &&
        SillyTavern_API_ACU.eventTypes
      ) {
        logDebug_ACU('[提示词模板] 可用的事件类型:', Object.keys(SillyTavern_API_ACU.eventTypes));
        
        if (SillyTavern_API_ACU.eventTypes.CHAT_COMPLETION_SETTINGS_READY) {
          if (typeof SillyTavern_API_ACU.eventSource.makeLast === 'function') {
            SillyTavern_API_ACU.eventSource.makeLast(
              SillyTavern_API_ACU.eventTypes.CHAT_COMPLETION_SETTINGS_READY,
              handleChatCompletionReady_ACU
            );
            logDebug_ACU('[提示词模板] 已注册 CHAT_COMPLETION_SETTINGS_READY 事件监听（makeLast）');
          } else {
            SillyTavern_API_ACU.eventSource.on(
              SillyTavern_API_ACU.eventTypes.CHAT_COMPLETION_SETTINGS_READY,
              handleChatCompletionReady_ACU
            );
            logDebug_ACU('[提示词模板] 已注册 CHAT_COMPLETION_SETTINGS_READY 事件监听（on）');
          }
        }
        
        if (SillyTavern_API_ACU.eventTypes.CHAT_CHANGED) {
          noteChatSwitchForDeletionGuard_ACU();
          SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes.CHAT_CHANGED, (chatFileName: string) => {
            markChatChangedForEndedGate_ACU();
            noteChatSwitchForDeletionGuard_ACU();
            chatChangeEpoch_ACU += 1;
            void handleChatChangedEvent_ACU(chatFileName);
          });
        }

        const handleChatDeletedForResurrection_ACU = (deletedChatName: unknown): void => {
          const candidate = takeDeletedOpenChatCandidate_ACU(String(deletedChatName ?? '').trim());
          if (!candidate) return;
          setTimeout(() => {
            void redeleteResurrectedChat_ACU(candidate).then(outcome => {
              if (outcome === 'reopened' || outcome === 'delete_failed') {
                showToastr_ACU('warning', `聊天「${candidate.name}」在删除途中被数据库存盘写回了，如仍要删除，请再删一次。`, '数据库');
              } else if (outcome !== 'absent') {
                logWarn_ACU(`[删除聊天] 「${candidate.name}」写回核对：${outcome === 'redeleted' ? '删除途中被存盘写回，已补删' : '聊天列表读取不全，未核对'}`);
              }
            }).catch((error: any) => {
              logWarn_ACU('[删除聊天] 核对被删聊天是否被写回失败:', error?.message || error);
            });
          }, 2000);
        };

        const handleChatDeletedForVectorCleanup_ACU = (deletedChatName: unknown): void => {
          const name = String(deletedChatName || '').trim();
          if (!name) return;
          const runCleanup = (): void => {
            void cleanupSummaryVectorIndexForDeletedChat_ACU(name).catch((error: any) => {
              logWarn_ACU('[交火向量索引] 聊天删除清理失败（将由孤儿清扫兜底）:', error?.message || error);
            });
          };
          setTimeout(runCleanup, 5000);
          setTimeout(runCleanup, SUMMARY_VECTOR_INDEX_SAFE_GC_GRACE_PERIOD_MS_ACU + 60_000);
        };
        if (SillyTavern_API_ACU.eventTypes.CHAT_DELETED) {
          SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes.CHAT_DELETED, (deletedChatName: unknown) => {
            handleChatDeletedForResurrection_ACU(deletedChatName);
            handleChatDeletedForVectorCleanup_ACU(deletedChatName);
          });
          logDebug_ACU('[交火向量索引] 已注册 CHAT_DELETED 向量清理监听');
        }
        const groupChatDeletedEventType = (SillyTavern_API_ACU.eventTypes as Record<string, string>)['GROUP_CHAT_DELETED'];
        if (groupChatDeletedEventType) {
          SillyTavern_API_ACU.eventSource.on(groupChatDeletedEventType, handleChatDeletedForVectorCleanup_ACU);
          logDebug_ACU('[交火向量索引] 已注册 GROUP_CHAT_DELETED 向量清理监听');
        }
        setTimeout(() => {
          void sweepOrphanSummaryVectorIndexFiles_ACU().catch((error: any) => {
            logWarn_ACU('[交火向量索引] 孤儿清扫失败:', error?.message || error);
          });
        }, 60_000);

        if (SillyTavern_API_ACU.eventTypes.MESSAGE_SENT) {
          SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes.MESSAGE_SENT, (messageId: any) => {
            try {
              recordLastUserSend_ACU(messageId);
            } catch (e) {}
          });
        }

        installSendIntentCaptureHooks_ACU();

        if (SillyTavern_API_ACU.eventTypes.GENERATION_STARTED) {
          SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes.GENERATION_STARTED, (type: any, params: any, dryRun: any) => {
            try {
              _set_wasStoppedByUser_ACU(false);
              let preSignature: AiFloorSignatureEx_ACU | undefined;
              try {
                preSignature = toAiFloorSignatureEx_ACU(scanAiFloorSignature_ACU(SillyTavern_API_ACU?.chat));
              } catch {
                preSignature = undefined;
              }
              const quietLike = isQuietLikeGeneration_ACU(type, params);
              if (!dryRun && !quietLike && !params?.automatic_trigger) {
                cancelPendingAutoTasks_ACU('generation_started');
                foregroundTurnStopped_ACU = false;
                regenerateAwaitingDeletion_ACU = type === 'regenerate';
              }
              const context = recordGenerationContext_ACU(type, params, dryRun, preSignature);
              bindContinuationInternalAiGenerationStarted_ACU(context.seq);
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
              const selfInitiated = Date.now() - selfHostStopAt_ACU <= SELF_HOST_STOP_WINDOW_MS_ACU;
              selfHostStopAt_ACU = 0;
              if (!selfInitiated) _set_wasStoppedByUser_ACU(true);
              hostGenerationStopSeq_ACU += 1;
              const discarded = discardLatestGenerationContext_ACU();
              const stoppedBackground = !!discarded
                && (discarded.dryRun || isQuietLikeGeneration_ACU(discarded.type, discarded.params));
              if (!stoppedBackground) {
                foregroundTurnStopped_ACU = true;
                regenerateAwaitingDeletion_ACU = false;
                cancelPendingAutoTasks_ACU('generation_stopped');
              }
              void getContinuationHostGenerationBridge_ACU()?.onGenerationStopped(discarded?.seq);
            } catch (e) {}
          });
        }
        if (SillyTavern_API_ACU.eventTypes.GENERATION_ENDED) {
            const onGenerationEnded = (message_id: any) => {
                logDebug_ACU(`ACU GENERATION_ENDED event for message_id: ${message_id}`);
                const chatAtCapture = SillyTavern_API_ACU?.chat || [];
                const floorScan_ACU = scanAiFloorSignature_ACU(chatAtCapture);
                let endedSignatureEx: AiFloorSignatureEx_ACU | undefined;
                try {
                    endedSignatureEx = toAiFloorSignatureEx_ACU(floorScan_ACU);
                } catch {
                    endedSignatureEx = undefined;
                }
                const generationEndMatch = resolveGenerationContextForEnded_ACU(endedSignatureEx);
                if (generationEndMatch.status === 'ambiguous') {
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
                const quietLike = generationContext ? isQuietLikeGeneration_ACU(generationContext.type, generationContext.params) : false;
                const automaticTrigger = Boolean(generationContext?.params?.automatic_trigger);
                const agentResume = generationContext?.params?.agentResume === true;
                const continuationEventContext = {
                  allowOrdinaryLooseClaim: !generationContext || (!generationContext.dryRun && !quietLike && !automaticTrigger && !agentResume),
                  automaticTrigger,
                  quietLike,
                  dryRun: Boolean(generationContext?.dryRun),
                };
                if (continuationBridge?.claimsGenerationEnded(generationContext?.seq, continuationEventContext)) {
                  void continuationBridge.onGenerationEnded(message_id, generationContext?.seq, continuationEventContext);
                }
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
                      generationSeq: generationContext?.seq ?? (generationGate_ACU.generationSeq > 0 ? generationGate_ACU.generationSeq : undefined),
                      preSignature: generationContext?.preSignature ?? undefined,
                  }
                  : undefined;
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

            };
            if (typeof SillyTavern_API_ACU.eventSource.makeFirst === 'function') {
              SillyTavern_API_ACU.eventSource.makeFirst(SillyTavern_API_ACU.eventTypes.GENERATION_ENDED, onGenerationEnded);
            } else {
              SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes.GENERATION_ENDED, onGenerationEnded);
            }
        }

        attachMvuAnalysisGate_ACU({
          eventSource: SillyTavern_API_ACU.eventSource,
          requestRerun: () => { void handleNewMessageDebounced_ACU('MVU_ANALYSIS_ENDED'); },
        });

        if (SillyTavern_API_ACU.eventTypes.GENERATION_AFTER_COMMANDS) {
          SillyTavern_API_ACU.eventSource.on(SillyTavern_API_ACU.eventTypes.GENERATION_AFTER_COMMANDS, async (type: any, params: any, dryRun: any) => {
            try {
            if (params?._qrf_processed_by_hook) return;
            const sendLease = captureSendLease_ACU();
            const shouldProcessSummaryVectorIndex = shouldProcessSummaryVectorIndexForGeneration_ACU(type, params, dryRun);
            const shouldProcessDecisionRecall = shouldProcessDecisionRecallForGeneration_ACU(type, params, dryRun);
            const shouldProcessPlot = shouldProcessDecisionRecall || shouldProcessPlotForGeneration_ACU(type, params, dryRun);
            const runPlanning_ACU = shouldProcessDecisionRecall ? runDecisionRecallWithUI_ACU : runOptimizationLogicWithUI_ACU;
            const planningNotice_ACU = shouldProcessDecisionRecall ? DECISION_RECALL_PENDING_NOTICE_ACU : PLOT_PENDING_NOTICE_ACU;
            const retryOfStoppedSend = isRetryOfStoppedSend_ACU(type);
            if (!dryRun && !params?.automatic_trigger && !isQuietLikeGeneration_ACU(type, params)) {
              clearStoppedSendRetry_ACU();
            }
            const plotScope_ACU = shouldProcessPlot ? capturePlotRuntimeScope_ACU() : null;
            const plotScopeStillCurrent_ACU = (): boolean => {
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
            if (!shouldProcessSummaryVectorIndex && !shouldProcessPlot) return;
            const chatAtStart = SillyTavern_API_ACU.chat;
            const lastAtStart = chatAtStart?.length ? (chatAtStart as any)[chatAtStart.length - 1] : null;
            const pendingTextInBox = String(getSendTextareaValue_ACU() || '');
            const pendingDisguiseEnabled = settings_ACU?.plotSettings?.pendingDisguiseEnabled === true;
            let disguise: PlotPendingDisguiseHandle_ACU | null = null;
            let textForHost = pendingTextInBox;
            try {
            if (shouldProcessSummaryVectorIndex) {
              try {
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
                  userInput: lastUserText, source: 'generation_after_commands', isActive: sendLease.isActive,
                });
                logDebug_ACU(`[交火模式纪要索引] GENERATION_AFTER_COMMANDS 发送前处理完成：success=${summaryVectorResult.success}, skipped=${summaryVectorResult.skipped === true}, reason=${summaryVectorResult.reason || 'none'}, keywords=${summaryVectorResult.keywordCount ?? 0}, injected=${summaryVectorResult.injectedCount ?? 0}`);
                if (!sendLease.isActive()) {
                  stopSendAfterLostLease_ACU(sendLease);
                  return;
                }
                if (isSummaryVectorRecallFailure_ACU(summaryVectorResult)) {
                  logWarn_ACU(`[交火模式纪要索引] 发送前召回失败（${summaryVectorResult.reason || 'unknown'}），本次生成已停止。`);
                  stopHostGeneration_ACU();
                  markStoppedSendForRetry_ACU();
                  showToastr_ACU('error', SUMMARY_RECALL_FAILED_STOP_NOTICE_ACU, '交火召回失败');
                  return;
                }
              } catch (error) {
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

            const lastMessageIndex = chat.length - 1;
            const lastMessage = chat[lastMessageIndex];

            if (!plotScopeStillCurrent_ACU()) {
              logWarn_ACU('[剧情推进] GENERATION_AFTER_COMMANDS 作用域已变化，放弃策略1结果写回');
              return;
            }

            const s1 = await orchestrateAfterCommandsStrategy1_ACU(
              lastMessage,
              lastMessageIndex,
              runPlanning_ACU,
              plotScope_ACU ? { runtimeScope: plotScope_ACU } : undefined,
            );

            if (!plotScopeStillCurrent_ACU()) {
              logWarn_ACU('[剧情推进] GENERATION_AFTER_COMMANDS 作用域已变化，放弃策略1结果写回');
              return;
            }

            if (s1.action !== 'no_match') {
              switch (s1.action) {
                case 'failed':
                case 'aborted': {
                  const interrupted = s1.action === 'aborted' ? !!s1.manual : (s1.apiRetriesExhausted === true || s1.blocked === true);
                  if (interrupted) {
                    stopHostGeneration_ACU();
                    try {
                      const chatNow = SillyTavern_API_ACU.chat;
                      const lastNow = chatNow?.length ? chatNow[chatNow.length - 1] : null;
                      if (lastNow && lastNow.is_user && String(lastNow.mes || '') === String(s1.originalMessage || '')) {
                        if (typeof SillyTavern_API_ACU.deleteLastMessage === 'function') await SillyTavern_API_ACU.deleteLastMessage();
                        else if ((window as any).SillyTavern?.deleteLastMessage) await (window as any).SillyTavern.deleteLastMessage();
                      }
                    } catch (e) {}
                    const restore = s1.restoreText || (s1.action === 'failed' ? s1.originalMessage : '') || '';
                    if (disguise) textForHost = restore;
                    else try { setSendTextareaValue_ACU(restore); } catch (e) {}
                  }
                  break;
                }

                case 'planned':
                  params.prompt = s1.finalMessage;
                  lastMessage.mes = s1.finalMessage;
                  emitMessageUpdated_ACU(lastMessageIndex);
                  if (disguise) {
                    if (disguise.originalText === s1.originalMessage) textForHost = '';
                  } else if (getSendTextareaValue_ACU() === s1.originalMessage) setSendTextareaValue_ACU('');
                  break;

              }
              return;
            }

            if (!shouldProcessPlot && !isRecentUserSendIntent_ACU()) return;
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

            if (!plotScopeStillCurrent_ACU()) {
              logWarn_ACU('[剧情推进] GENERATION_AFTER_COMMANDS 作用域已变化，放弃策略2结果写回');
              return;
            }
            const s2 = await orchestrateAfterCommandsStrategy2_ACU(
              String(textInBox || ''),
              runPlanning_ACU,
              plotScope_ACU ? { runtimeScope: plotScope_ACU } : undefined,
            );

            if (!plotScopeStillCurrent_ACU()) {
              logWarn_ACU('[剧情推进] GENERATION_AFTER_COMMANDS 作用域已变化，放弃策略2结果写回');
              return;
            }

            switch (s2.action) {
              case 'failed':
              case 'aborted': {
                if (s2.manual || s2.apiRetriesExhausted === true || s2.blocked === true) {
                  stopHostGeneration_ACU();
                  markStoppedSendForRetry_ACU();
                }
                break;
              }

              case 'planned':
                textForHost = s2.finalMessage!;
                if (!disguise) setSendTextareaValue_ACU(s2.finalMessage!);
                try { params.prompt = s2.finalMessage; } catch (e) {}
                break;
            }

            generationGate_ACU.lastUserSendIntentAt = 0;
            } finally {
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
                    cancelPendingAutoTasks_ACU(evName === 'MESSAGE_DELETED' ? 'message_deleted' : 'message_swiped');
                    const abortedFillRequests_ACU = abortTableFillRequestsWithStaleTarget_ACU();
                    if (abortedFillRequests_ACU > 0) {
                        logDebug_ACU(`[聊天变更] ${evName} 后中止了 ${abortedFillRequests_ACU} 个目标楼层已失效的在途填表请求。`);
                    }
                    if (evName === 'MESSAGE_DELETED') {
                        try { noteMessagesPresentAtDeletion_ACU(); } catch (error) { logWarn_ACU('[删楼守卫] 删楼当刻登记在场楼层失败:', error); }
                    }
                    scheduleChatMutationRefresh_ACU(evName === 'MESSAGE_DELETED' ? 'chat_modified_deleted' : 'chat_modified_swiped');
                    if (evName === 'MESSAGE_DELETED' && regenerateAwaitingDeletion_ACU) {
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
      if (SillyTavern_API_ACU && SillyTavern_API_ACU.chatId) {
          scheduleInitChainRun_ACU(1000, 'initWithChatId', () => runStartupChatInit_ACU(SillyTavern_API_ACU!.chatId));
      } else {
          logWarn_ACU('ACU: chatId not available on initial load. Starting polling...');
          let pollCount = 0;
          const maxPolls = 75;
          const pollTimer = setInterval(() => {
              pollCount++;
              const chatId = SillyTavern_API_ACU?.chatId;
              if (chatId) {
                  clearInterval(pollTimer);
                  logDebug_ACU(`ACU: chatId became available after ${pollCount * 200}ms polling: ${chatId}`);
                  scheduleInitChainRun_ACU(0, 'chatId-polling', () => runStartupChatInit_ACU(chatId));
              } else if (pollCount >= maxPolls) {
                  clearInterval(pollTimer);
                  logWarn_ACU(`ACU: chatId still not available after ${maxPolls * 200}ms polling. Waiting for CHAT_CHANGED event.`);
              }
          }, 200);
      }
    } else {
      logError_ACU('ACU: Failed to initialize. Core APIs not available on DOM ready.');
      console.error('数据库初始化失败：核心API加载失败。');
    }
  }
