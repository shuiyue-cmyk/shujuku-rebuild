
import {
  AUTO_UPDATE_FLOOR_INCREASE_DELAY_ACU
} from '../../../shared/defaults';
import {
  showToastr_ACU
} from '../../theme/toast';

import {
  getChatArray_ACU
} from '../../../service/chat/chat-service';


import {
  allChatMessages_ACU,
  isAutoUpdatingCard_ACU,
  wasStoppedByUser_ACU,
  _set_isAutoUpdatingCard_ACU,
  coreApisAreReady_ACU,
  currentChatFileIdentifier_ACU,
  currentJsonTableData_ACU,
  getCurrentIsolationKey_ACU,
  getAutoFillStopEpoch_ACU,
  lastTotalAiMessages_ACU,
  settings_ACU,
  _set_lastTotalAiMessages_ACU,
  _set_wasStoppedByUser_ACU,
  onTableFillRunEnded_ACU
} from '../../../service/runtime/state-manager';
import {
  processUpdates_ACU
} from '../update-process';
import {
  getSortedSheetKeys_ACU
} from '../../../service/template/chat-scope';
import {
  loadAllChatMessages_ACU
} from '../../../service/worldbook/pipeline';
import {
  getPendingStorageRuntimeLoad_ACU,
  getStorageProvider,
  isStorageRuntimeReadyForSyncRead_ACU
} from '../../../service/table/table-storage-strategy';
import { getPendingChatTemplateReconciliations_ACU } from '../../../service/template/template-preset-service';

import {
  topLevelWindow_ACU
} from '../../../shared/env';
import {
  logDebug_ACU
} from '../../../shared/utils';


import {
  purgeOldLayerData_ACU
} from './settings-ui-config';
import {
  buildAutoUpdatePlan_ACU,
  checkAutoUpdatePreConditions_ACU,
  executeAutoUpdatePlan_ACU,
  handleFloorIncreaseDelay_ACU
} from '../../../service/table/update-scheduler';
import {
  resolveLatestAiFloor_ACU,
  shouldSkipDuplicateAutoTableFill_ACU,
  recordAutoTableFillProcessedForFloor_ACU,
} from '../../../service/table/auto-fill-echo-guard';
import {
  executeAutoFillStagingGroups_ACU,
  refreshCommittedWorldbook_ACU,
  type CardUpdateProgressEvent
} from '../../../service/table/update-orchestrator';
import { formatPostCommitWarnings_ACU, type TableUpdatePostCommitWarning_ACU } from '../../../shared/post-commit-warnings';
import {
  isSqliteMode
} from '../../../service/table/storage-mode';
import {
  startRuntimePerformanceSpan_ACU
} from '../../../shared/runtime-performance';
import {
  logAutoFillSkip_ACU
} from '../../../shared/trigger-diagnostics';
import { countAiFloors_ACU } from '../../../shared/ai-floor';

function buildAutoUpdateProgressLabel_ACU(event: Partial<CardUpdateProgressEvent>): string {
    if (Number.isFinite(event.currentBatch) && Number.isFinite(event.totalBatches)) {
        return `第 ${event.currentBatch}/${event.totalBatches} 批`;
    }
    return '当前批次';
}

function buildAutoUpdateProgressMessage_ACU(event: CardUpdateProgressEvent): string {
    const batchLabel = buildAutoUpdateProgressLabel_ACU(event);
    switch (event.phase) {
        case 'preparing':
            return `${batchLabel}：准备AI输入...`;
        case 'calling_ai':
            return `${batchLabel}：第 ${event.attempt || 1}/${event.maxRetries || 1} 次调用AI进行增量更新...`;
        case 'parsing':
            return `${batchLabel}：解析并应用AI返回的更新...`;
        case 'saving':
            return `${batchLabel}：正在将更新后的数据库保存到聊天记录...`;
        case 'chunk_done':
            return `${batchLabel}：分块处理成功...`;
        case 'complete':
            return `${batchLabel}：数据库增量更新成功！`;
        case 'retry':
            return `${batchLabel}：第 ${event.attempt || 1}/${event.maxRetries || 1} 次尝试失败，5秒后重试...${event.message ? ` (${event.message})` : ''}`;
        case 'error':
            return `${batchLabel}：错误：更新失败。`;
        default:
            return `${batchLabel}：正在处理...`;
    }
}

async function refreshRuntimeDataAndNotifyAfterAutoUpdate_ACU(): Promise<{ postCommitWarnings?: TableUpdatePostCommitWarning_ACU[] }> {
    const data = getStorageProvider().getCurrentData() || currentJsonTableData_ACU;
    const postCommitWarnings = data ? await refreshCommittedWorldbook_ACU(data) : [];
    try {
        (topLevelWindow_ACU as any).AutoCardUpdaterAPI?._notifyTableUpdate?.();
    } catch (_) {}
    return postCommitWarnings.length ? { postCommitWarnings } : {};
}

function handleAutoGroupedProgressEvent_ACU(event: CardUpdateProgressEvent) {
    if (event.phase === 'retry') showToastr_ACU('warning', buildAutoUpdateProgressMessage_ACU(event), { timeOut: 5000 });
}

let autoUpdateTriggerInFlight_ACU = false;
interface AutoUpdateRequest_ACU {
  scopeKey: string;
  scheduleEpoch: number;
  stopEpoch: number;
  context?: { runId?: string; parentSpanId?: string };
}

let pendingAutoUpdateRequest_ACU: AutoUpdateRequest_ACU | null = null;
let autoUpdateScheduleEpoch_ACU = 0;
let autoUpdateReadinessWait_ACU: AbortController | null = null;

export function invalidateAutoUpdateScheduling_ACU(): void {
  autoUpdateScheduleEpoch_ACU += 1;
  autoUpdateReadinessWait_ACU?.abort();
}

function autoUpdateRequestIsCurrent_ACU(request: AutoUpdateRequest_ACU): boolean {
  return request.scopeKey === currentAutoUpdateScopeKey_ACU()
    && request.scheduleEpoch === autoUpdateScheduleEpoch_ACU
    && request.stopEpoch === getAutoFillStopEpoch_ACU();
}

function getPendingAutoUpdateReadiness_ACU(): Promise<unknown>[] {
  const pending = getPendingChatTemplateReconciliations_ACU();
  const storageLoad = getPendingStorageRuntimeLoad_ACU();
  return storageLoad ? [...pending, storageLoad] : pending;
}

async function waitForAutoUpdateReadiness_ACU(request: AutoUpdateRequest_ACU, pending: Promise<unknown>[]): Promise<boolean> {
  const controller = new AbortController();
  autoUpdateReadinessWait_ACU = controller;
  let cancelWait!: () => void;
  const cancelled = new Promise<void>(resolve => { cancelWait = resolve; });
  controller.signal.addEventListener('abort', cancelWait, { once: true });
  try {
    do {
      await Promise.race([Promise.allSettled(pending), cancelled]);
      if (!autoUpdateRequestIsCurrent_ACU(request)) return false;
      pending = getPendingAutoUpdateReadiness_ACU();
    } while (pending.length > 0);
    if (isSqliteMode() && !isStorageRuntimeReadyForSyncRead_ACU()) {
      logAutoFillSkip_ACU('preconditions_failed', { preconditionReason: 'runtime_not_ready' });
      return false;
    }
    return true;
  } finally {
    controller.signal.removeEventListener('abort', cancelWait);
    if (autoUpdateReadinessWait_ACU === controller) autoUpdateReadinessWait_ACU = null;
  }
}

let autoUpdateWaitingForFillRunEnd_ACU: AutoUpdateRequest_ACU | null = null;
let fillRunEndSubscribed_ACU = false;

function waitForFillRunEndThenRetrigger_ACU(request: AutoUpdateRequest_ACU): void {
  autoUpdateWaitingForFillRunEnd_ACU = request;
  if (fillRunEndSubscribed_ACU) return;
  fillRunEndSubscribed_ACU = true;
  onTableFillRunEnded_ACU(() => {
    const waiting = autoUpdateWaitingForFillRunEnd_ACU;
    if (!waiting || autoUpdateTriggerInFlight_ACU) return;
    autoUpdateWaitingForFillRunEnd_ACU = null;
    queueMicrotask(() => {
      if (!wasStoppedByUser_ACU && autoUpdateRequestIsCurrent_ACU(waiting)) void triggerAutomaticUpdateIfNeeded_ACU(waiting.context);
    });
  });
}

function currentAutoUpdateScopeKey_ACU(): string {
  return `${String(currentChatFileIdentifier_ACU || '')}::${String(getCurrentIsolationKey_ACU() || '')}`;
}

  export async function triggerAutomaticUpdateIfNeeded_ACU(
    performanceContext?: { runId?: string; parentSpanId?: string },
  ) {
    logDebug_ACU('ACU Auto-Trigger: Starting independent check...');
    const request: AutoUpdateRequest_ACU = {
      scopeKey: currentAutoUpdateScopeKey_ACU(),
      scheduleEpoch: autoUpdateScheduleEpoch_ACU,
      stopEpoch: getAutoFillStopEpoch_ACU(),
      context: performanceContext,
    };
    if (autoUpdateTriggerInFlight_ACU) {
      pendingAutoUpdateRequest_ACU = request;
      logDebug_ACU('ACU Auto-Trigger: trigger already in flight. Coalescing a follow-up run.');
      logAutoFillSkip_ACU('auto_update_coalesced', {
        inFlight: true,
      });
      return;
    }
    const autoFillTargetFloor = resolveLatestAiFloor_ACU(getChatArray_ACU());
    const autoFillChatKey = String(currentChatFileIdentifier_ACU ?? '');
    if (shouldSkipDuplicateAutoTableFill_ACU(autoFillTargetFloor)) {
      logDebug_ACU(
        `[自动填表] 第 ${autoFillTargetFloor!.messageIndex} 楼（messageId=${autoFillTargetFloor!.messageId}）已完成自动填表，跳过重复自动触发`,
      );
      logAutoFillSkip_ACU('duplicate_auto_fill_ended', {
        messageId: autoFillTargetFloor!.messageId,
        resolvedMessageIndex: autoFillTargetFloor!.messageIndex,
      });
      return;
    }
    autoUpdateTriggerInFlight_ACU = true;
    const performanceSpan = startRuntimePerformanceSpan_ACU('auto-update-trigger', {
      ...performanceContext,
      settings: settings_ACU,
    });

    try {
    const checkPreconditions = () => checkAutoUpdatePreConditions_ACU(
        settings_ACU,
        coreApisAreReady_ACU,
        isAutoUpdatingCard_ACU,
        currentJsonTableData_ACU,
        allChatMessages_ACU.length
    );
    let preCheck = checkPreconditions();
    if (preCheck.canProceed || preCheck.code === 'runtime_not_ready' || preCheck.code === 'chat_too_short') {
      const pending = getPendingAutoUpdateReadiness_ACU();
      if (pending.length > 0) {
        if (!await waitForAutoUpdateReadiness_ACU(request, pending)) return;
        preCheck = checkPreconditions();
      }
    }
    if (!preCheck.canProceed) {
      logDebug_ACU(`ACU Auto-Trigger: ${preCheck.reason} Skipping.`);
      if (preCheck.code === 'update_in_flight') waitForFillRunEndThenRetrigger_ACU(request);
      logAutoFillSkip_ACU('preconditions_failed', {
        aiFloorCount: countAiFloors_ACU(allChatMessages_ACU),
        inFlight: isAutoUpdatingCard_ACU,
        preconditionReason: preCheck.code,
      });
      return;
    }
    _set_wasStoppedByUser_ACU(false);

    let liveChat = getChatArray_ACU();
    if (!liveChat || liveChat.length === 0) {
      logAutoFillSkip_ACU('empty_chat');
      return;
    }

    let totalAiMessages = countAiFloors_ACU(liveChat);

    const delayResult = await handleFloorIncreaseDelay_ACU(
        totalAiMessages,
        lastTotalAiMessages_ACU,
        AUTO_UPDATE_FLOOR_INCREASE_DELAY_ACU,
        getChatArray_ACU,
        _set_lastTotalAiMessages_ACU
    );
    if (delayResult === null) {
      logAutoFillSkip_ACU('empty_chat');
      return;
    }
    if (delayResult) {
        liveChat = delayResult.liveChat;
        totalAiMessages = delayResult.totalAiMessages;
    }

    if (!autoUpdateRequestIsCurrent_ACU(request)) return;
    const pending = getPendingAutoUpdateReadiness_ACU();
    if (pending.length > 0) {
      if (!await waitForAutoUpdateReadiness_ACU(request, pending)) return;
      const recheck = checkPreconditions();
      if (!recheck.canProceed) {
        if (recheck.code === 'update_in_flight') waitForFillRunEndThenRetrigger_ACU(request);
        return;
      }
      liveChat = getChatArray_ACU();
      totalAiMessages = countAiFloors_ACU(liveChat);
    }
    const triggerIsolationKey = getCurrentIsolationKey_ACU();
    const plan = buildAutoUpdatePlan_ACU(
      liveChat,
      currentJsonTableData_ACU,
      settings_ACU,
      triggerIsolationKey,
      { runId: performanceContext?.runId || performanceSpan.id, parentSpanId: performanceSpan.id },
    );
    if (plan.tablesToUpdate.length === 0) {
      logAutoFillSkip_ACU('no_tables_due', { aiFloorCount: totalAiMessages });
      return;
    }

    const totalGroups = Object.keys(plan.updateGroups).length;
    const maxConcurrentGroups = Math.max(1, settings_ACU.maxConcurrentGroups || 1);
    if (totalGroups > maxConcurrentGroups) {
        showToastr_ACU('info', `检测到 ${plan.tablesToUpdate.length} 个表格需要更新，将分批并发处理 ${totalGroups} 组（每批最多 ${maxConcurrentGroups} 组）。`);
    } else {
        showToastr_ACU('info', `检测到 ${plan.tablesToUpdate.length} 个表格需要更新，将并发处理 ${totalGroups} 组。`);
    }

    let fillStartNotified = false;
    const notifyFillStart = () => {
      if (fillStartNotified) return;
      fillStartNotified = true;
      try { (topLevelWindow_ACU as any).AutoCardUpdaterAPI?._notifyTableFillStart?.(); } catch {}
    };
    const result = await executeAutoUpdatePlan_ACU(
        plan,
        settings_ACU,
        _set_isAutoUpdatingCard_ACU,
        {
            processUpdates: (indices, mode, options) => processUpdates_ACU(indices, mode, { ...options, onTableFillStart: notifyFillStart }),
            processStagingGroupedUpdates: (groups, mode, options) => {
                const upstreamProgress = options?.onProgress;
                return executeAutoFillStagingGroups_ACU(groups, mode, {
                    ...options,
                    boundary: {
                        fullCheckpointIndices: plan.boundary?.fullCheckpointIndices || [],
                        requiresBoundaryStaging: plan.boundary?.requiresBoundaryStaging || false,
                    },
                    abortController: new AbortController(),
                    onProgress: event => {
                        if (event.phase === 'calling_ai') notifyFillStart();
                        upstreamProgress?.(event);
                        handleAutoGroupedProgressEvent_ACU(event);
                    },
                });
            },
            refreshData: () => refreshRuntimeDataAndNotifyAfterAutoUpdate_ACU(),
            loadAllChatMessages: () => loadAllChatMessages_ACU(),
            purgeOldLayerData: () => purgeOldLayerData_ACU(),
        },
        { runId: performanceContext?.runId || performanceSpan.id, parentSpanId: performanceSpan.id },
    );

    if (result.totalGroups > 0 && result.failedGroups === 0 && !wasStoppedByUser_ACU) {
      const recordedFloor = recordAutoTableFillProcessedForFloor_ACU(autoFillTargetFloor, autoFillChatKey);
      if (recordedFloor) {
        logDebug_ACU(`[自动填表] 已登记第 ${recordedFloor.messageIndex} 楼的自动填表完成记录，用于回声触发判重`);
      }
    }

    if (result.failedGroups > 0) {
        const firstError = Array.isArray(result.errors) && result.errors.length > 0 ? result.errors[0] : '';
        showToastr_ACU('warning', firstError
            ? `并发分组更新有 ${result.failedGroups} 组失败：${firstError}`
            : `并发分组更新有 ${result.failedGroups} 组失败，请查看日志。`);
    }
    const postCommitWarningText = formatPostCommitWarnings_ACU(result.postCommitWarnings);
    if (postCommitWarningText) showToastr_ACU('warning', postCommitWarningText);
    } finally {
      performanceSpan.end({
        messageCount: getChatArray_ACU()?.length || 0,
        sheetCount: currentJsonTableData_ACU ? getSortedSheetKeys_ACU(currentJsonTableData_ACU).length : 0,
        sqlite: isSqliteMode(),
      });
      autoUpdateTriggerInFlight_ACU = false;
      const followUp = pendingAutoUpdateRequest_ACU;
      pendingAutoUpdateRequest_ACU = null;
      if (followUp) queueMicrotask(() => {
        if (!wasStoppedByUser_ACU && autoUpdateRequestIsCurrent_ACU(followUp)) void triggerAutomaticUpdateIfNeeded_ACU(followUp.context);
      });
    }
  }

