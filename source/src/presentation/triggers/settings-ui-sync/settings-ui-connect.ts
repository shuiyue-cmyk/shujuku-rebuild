



import {
  SillyTavern_API_ACU,
  toastr_API_ACU,
  _set_SillyTavern_API_ACU,
  _set_TavernHelper_API_ACU,
  _set_jQuery_API_ACU,
  _set_toastr_API_ACU
} from '../../../shared/host-api';
import {
  buildTavernHelperCompat_ACU,
  formatHostCapabilities_ACU
} from '../../../shared/host-compat/tavern-helper-compat';
import {
  jQuery_API_ACU
} from '../../dom-utils';
import {
  getHostWindow
} from '../../../shared/runtime-env';
import {
  getChatArray_ACU
} from '../../../service/chat/chat-service';

import {
  AI_MATERIALIZATION_MAX_RETRIES_ACU,
  AI_MATERIALIZATION_RETRY_DELAY_MS_ACU,
  NEW_MESSAGE_DEBOUNCE_DELAY_ACU,
  autoFillDebounceTimer_ACU,
  isAutoUpdatingCard_ACU,
  wasStoppedByUser_ACU,
  _set_autoFillDebounceTimer_ACU,
  _set_wasStoppedByUser_ACU,
  coreApisAreReady_ACU,
  currentChatFileIdentifier_ACU,
  getCurrentIsolationKey_ACU,
  getAutoFillStopEpoch_ACU,
  hasActiveForegroundGeneration_ACU,
  settings_ACU,
  _set_coreApisAreReady_ACU
} from '../../../service/runtime/state-manager';


import {
  loadAllChatMessages_ACU
} from '../../../service/worldbook/pipeline';



import {
  logDebug_ACU,
  logError_ACU,
  logWarn_ACU
} from '../../../shared/utils';
import {
  startRuntimePerformanceSpan_ACU
} from '../../../shared/runtime-performance';
import {
  executeContentOptimization_ACU
} from '../../components/optimization-ui';
import {
  maybeLiftWorldbookSuppression_ACU
} from '../../../service/runtime/helpers-remaining';
import {
  invalidateAutoUpdateScheduling_ACU,
  triggerAutomaticUpdateIfNeeded_ACU
} from './settings-ui-trigger';
import {
  evaluateNewMessageAction_ACU,
  resolveGeneratedAiMessageIndex_ACU,
  type AutoFillIntent_ACU
} from '../../../service/runtime/message-handler';
import {
  resolveAiFloorSignatureEx_ACU
} from '../../../service/table/auto-fill-echo-guard';
import {
  logAutoFillSkip_ACU
} from '../../../shared/trigger-diagnostics';
import {
  countAiFloors_ACU,
  countAiModelOutputFloors_ACU
} from '../../../shared/ai-floor';
import {
  getMvuAnalysisGateState_ACU,
  waitForMvuAnalysisToSettle_ACU
} from '../../../service/runtime/mvu-analysis-gate';

  let autoFillRunSequence_ACU = 0;
  let latestAutoFillRunId_ACU: string | null = null;

  export function attemptToLoadCoreApis_ACU() {
    const hostWin: any = getHostWindow();

    let stApi: any;
    {
      const rawST = hostWin.SillyTavern || (window as any).SillyTavern;
      if (rawST && typeof rawST.getContext === 'function') {
        stApi = new Proxy({}, {
          get(_target, prop: string | symbol) {
            try {
              const ctx = rawST.getContext();
              if (!ctx) return undefined;
              return (ctx as any)[prop as any];
            } catch (e) {
              return undefined;
            }
          },
          has(_target, prop: string | symbol) {
            try {
              const ctx = rawST.getContext();
              return !!ctx && (prop as any) in (ctx as any);
            } catch (e) {
              return false;
            }
          },
        });
        logDebug_ACU('[CoreAPI] 插件模式：已用 Proxy 包装 SillyTavern API（每次读取都走 getContext()）');
      } else {
        stApi = rawST;
        logWarn_ACU('[CoreAPI] 插件模式：SillyTavern.getContext 不可用，降级为直接访问 SillyTavern 对象');
      }
    }

    _set_SillyTavern_API_ACU(stApi);
    const iframeTH = typeof (window as any).TavernHelper !== 'undefined' ? (window as any).TavernHelper : undefined;
    const parentTH = typeof hostWin.TavernHelper !== 'undefined' ? hostWin.TavernHelper : undefined;
    const rawTH = iframeTH || parentTH;
    const hostCompat = buildTavernHelperCompat_ACU(rawTH, () => hostWin.SillyTavern?.getContext?.());
    _set_TavernHelper_API_ACU(hostCompat.api);

    const iframe$ = typeof (window as any).$ !== 'undefined' ? (window as any).$ : undefined;
    const parent$ = typeof hostWin.$ !== 'undefined' ? hostWin.$ : undefined;
    _set_jQuery_API_ACU(iframe$ || parent$);

    _set_toastr_API_ACU((typeof (window as any).toastr !== 'undefined' ? (window as any).toastr : null) || hostWin.toastr || null);
    _set_coreApisAreReady_ACU(!!(
      SillyTavern_API_ACU &&
      jQuery_API_ACU &&
      toastr_API_ACU
    ));
    if (!toastr_API_ACU) logWarn_ACU('toastr_API_ACU is MISSING.');
    if (coreApisAreReady_ACU) {
      logDebug_ACU('Core APIs successfully loaded for AutoCardUpdater.');
      if (!rawTH) {
        logWarn_ACU(`[CoreAPI] 未检测到酒馆助手（TavernHelper）：扩展以零依赖模式运行，AI 主 API 调用相关功能将降级；世界书读写按能力表降级到 SillyTavern 原生后端。${formatHostCapabilities_ACU(hostCompat.capabilities)}`);
      }
    } else {
      logError_ACU('Failed to load one or more critical APIs for AutoCardUpdater.');
    }
    return coreApisAreReady_ACU;
  }

  async function runIgnoreMvuEarlyReplace_ACU(
    eventType: string,
    intent: AutoFillIntent_ACU | undefined,
    scheduledChatKey: string,
    scheduledIsolationKey: string,
  ): Promise<boolean> {
    try {
      await loadAllChatMessages_ACU();
      if (currentChatFileIdentifier_ACU !== scheduledChatKey
        || getCurrentIsolationKey_ACU() !== scheduledIsolationKey) return false;
      const earlyChat = getChatArray_ACU();
      let earlyIndex: number | undefined;
      if (intent) {
        const earlyResolution = resolveGeneratedAiMessageIndex_ACU({ liveChat: earlyChat, intent });
        if (earlyResolution.kind !== 'resolved') return false;
        earlyIndex = earlyResolution.messageIndex;
        if (intent.preSignature) {
          const currentExSignature_ACU = resolveAiFloorSignatureEx_ACU(earlyChat);
          const startedExSignature_ACU = intent.preSignature;
          if (currentExSignature_ACU.aiFloorCount === startedExSignature_ACU.aiFloorCount
            && currentExSignature_ACU.latestAiMessageId === startedExSignature_ACU.latestAiMessageId
            && currentExSignature_ACU.latestContentHash === startedExSignature_ACU.latestContentHash) return false;
        }
      }
      const earlyResult = evaluateNewMessageAction_ACU(
        earlyChat,
        isAutoUpdatingCard_ACU,
        coreApisAreReady_ACU,
        wasStoppedByUser_ACU,
        settings_ACU.contentOptimizationSettings,
        earlyIndex,
      );
      if (earlyResult.action !== 'optimize_parallel'
        && earlyResult.action !== 'optimize_manual'
        && earlyResult.action !== 'optimize_then_update') return false;
      logDebug_ACU('[MVU联动] 忽略MVU更新已开启，正文替换不等闸门直接开跑');
      let cancelledByUser = false;
      const earlyReplaceSucceeded = await executeContentOptimization_ACU(earlyResult.lastMessageIndex!, {
        onCancelled: () => { cancelledByUser = true; },
      });
      if (cancelledByUser) {
        logDebug_ACU('[MVU联动] 早跑替换被用户取消，正常轮不再重跑替换');
        return true;
      }
      if (earlyReplaceSucceeded !== true) {
        logDebug_ACU('[MVU联动] 早跑替换未成功，交由正常管线接管');
        return false;
      }
      return true;
    } catch (error) {
      logDebug_ACU('[MVU联动] 忽略MVU更新早跑失败，交由正常管线兜底:', error);
      return false;
    }
  }

  let autoTaskEventEpoch_ACU = 0;
  let mvuGateOwnerEventEpoch_ACU = 0;

  export function cancelPendingAutoTasks_ACU(reason: string): void {
    autoTaskEventEpoch_ACU += 1;
    invalidateAutoUpdateScheduling_ACU();
    clearTimeout(autoFillDebounceTimer_ACU as any);
    _set_autoFillDebounceTimer_ACU(null);
    logDebug_ACU(`[新消息] 排队中的自动任务已作废（${reason}）`);
  }

  export async function handleNewMessageDebounced_ACU(eventType = 'unknown_acu', intent?: AutoFillIntent_ACU) {
    logDebug_ACU(
      `New message event (${eventType}) detected for ACU, debouncing for ${NEW_MESSAGE_DEBOUNCE_DELAY_ACU}ms...`,
    );
    const scheduledChatKey_ACU = intent?.chatKey ?? currentChatFileIdentifier_ACU;
    const scheduledIsolationKey_ACU = intent?.isolationKey ?? getCurrentIsolationKey_ACU();
    const scheduledRunId_ACU = `auto-fill-${++autoFillRunSequence_ACU}`;
    const scheduledStopEpoch_ACU = getAutoFillStopEpoch_ACU();
    const scheduledEventEpoch_ACU = autoTaskEventEpoch_ACU;
    latestAutoFillRunId_ACU = scheduledRunId_ACU;
    const isCurrentAutoFillRun_ACU = (): boolean => (
      latestAutoFillRunId_ACU === scheduledRunId_ACU
      && getAutoFillStopEpoch_ACU() === scheduledStopEpoch_ACU
    );
    const stopIfAutoFillRunStale_ACU = (stage: string): boolean => {
      if (getAutoFillStopEpoch_ACU() !== scheduledStopEpoch_ACU) {
        logDebug_ACU(`[新消息] 自动填表 run ${scheduledRunId_ACU} 已因停止代次失效（stage=${stage}），放弃旧回调`);
        return true;
      }
      const reason = autoTaskEventEpoch_ACU !== scheduledEventEpoch_ACU
        ? 'generation_changed'
        : hasActiveForegroundGeneration_ACU() ? 'generation_in_progress' : null;
      if (!reason) return false;
      logDebug_ACU(`[新消息] 自动任务 run ${scheduledRunId_ACU} 放弃（${reason}，stage=${stage}）`);
      logAutoFillSkip_ACU(reason, {
        eventType,
        eventMessageId: intent?.eventMessageId,
        messageId: intent?.eventMessageId,
        chatKey: scheduledChatKey_ACU,
        isolationKey: scheduledIsolationKey_ACU,
      });
      return true;
    };
    clearTimeout(autoFillDebounceTimer_ACU);
    _set_autoFillDebounceTimer_ACU(setTimeout(async () => {
      if (latestAutoFillRunId_ACU !== scheduledRunId_ACU) {
        logDebug_ACU(`[新消息] 自动填表 run ${scheduledRunId_ACU} 已被更新事件取代，放弃旧回调`);
        return;
      }
      if (stopIfAutoFillRunStale_ACU('debounce')) return;
      const performanceSpan = startRuntimePerformanceSpan_ACU('new-message-pipeline', {
        settings: settings_ACU,
        metrics: { source: eventType },
      });
      const performanceContext = { runId: scheduledRunId_ACU, parentSpanId: performanceSpan.id };
      try {
      _set_wasStoppedByUser_ACU(false);
      try { maybeLiftWorldbookSuppression_ACU(); } catch (e) {}

      const ignoreMvuUpdate_ACU = (settings_ACU as any)?.contentOptimizationSettings?.ignoreMvuUpdate === true;
      const isMvuRerun_ACU = eventType === 'MVU_ANALYSIS_ENDED';
      let earlyReplaceDone_ACU = false;
      if (ignoreMvuUpdate_ACU && !isMvuRerun_ACU) {
        earlyReplaceDone_ACU = await runIgnoreMvuEarlyReplace_ACU(eventType, intent, scheduledChatKey_ACU, scheduledIsolationKey_ACU);
      }
      if (stopIfAutoFillRunStale_ACU('after_early_replace')) return;
      const skipReplace_ACU = (ignoreMvuUpdate_ACU && isMvuRerun_ACU) || earlyReplaceDone_ACU;

      if (!getMvuAnalysisGateState_ACU().waiting) mvuGateOwnerEventEpoch_ACU = scheduledEventEpoch_ACU;
      const mvuGate_ACU = await waitForMvuAnalysisToSettle_ACU();
      if (stopIfAutoFillRunStale_ACU('after_mvu_gate')) return;
      if (mvuGate_ACU.mergedIntoExisting) {
        const ownerCancelled_ACU = mvuGateOwnerEventEpoch_ACU !== scheduledEventEpoch_ACU;
        if (!ownerCancelled_ACU || latestAutoFillRunId_ACU !== scheduledRunId_ACU) {
          logDebug_ACU('[MVU联动] 本次触发已并入在飞等待，交由创建者继续处理，本轮丢弃（防同楼双跑）');
          return;
        }
        logDebug_ACU('[MVU联动] 在飞等待的创建者已作废，由本轮（最新一轮）接手继续处理');
      }
      if (mvuGate_ACU.delayed) {
        logDebug_ACU(
          `[MVU联动] 闸门放行（reason=${mvuGate_ACU.reason}，等待 ${mvuGate_ACU.elapsedMs}ms，挂起=${mvuGate_ACU.suspended}），继续自动填表与正文替换`,
        );
      }

      const loadSpan = startRuntimePerformanceSpan_ACU('new-message-load-chat', {
        ...performanceContext,
        settings: settings_ACU,
      });
      try {
        await loadAllChatMessages_ACU();
      } finally {
        loadSpan.end();
      }
      if (stopIfAutoFillRunStale_ACU('after_chat_load')) return;

      {
        if (currentChatFileIdentifier_ACU !== scheduledChatKey_ACU) {
          logAutoFillSkip_ACU('chat_changed', {
            eventType,
            eventMessageId: intent?.eventMessageId,
            messageId: intent?.eventMessageId,
            chatKey: scheduledChatKey_ACU,
            isolationKey: scheduledIsolationKey_ACU,
            capturedChatLength: intent?.capturedChatLength,
            capturedAiFloorCount: intent?.capturedAiFloorCount,
          });
          return;
        }
        const liveIsolationKey = getCurrentIsolationKey_ACU();
        if (liveIsolationKey !== scheduledIsolationKey_ACU) {
          logAutoFillSkip_ACU('chat_changed', {
            eventType,
            eventMessageId: intent?.eventMessageId,
            messageId: intent?.eventMessageId,
            chatKey: scheduledChatKey_ACU,
            isolationKey: scheduledIsolationKey_ACU,
            liveIsolationKey,
            capturedChatLength: intent?.capturedChatLength,
            capturedAiFloorCount: intent?.capturedAiFloorCount,
          });
          return;
        }
      }

      let liveChat = getChatArray_ACU();

      let resolvedMessageIndex: number | undefined;
      if (intent) {
        let resolution = resolveGeneratedAiMessageIndex_ACU({ liveChat, intent });
        let retries = 0;
        while (resolution.kind === 'pending_materialization' && retries < AI_MATERIALIZATION_MAX_RETRIES_ACU) {
          await new Promise(resolve => setTimeout(resolve, AI_MATERIALIZATION_RETRY_DELAY_MS_ACU));
          if (currentChatFileIdentifier_ACU !== intent.chatKey || getCurrentIsolationKey_ACU() !== intent.isolationKey) {
            logAutoFillSkip_ACU('chat_changed', {
              eventType,
              eventMessageId: intent.eventMessageId,
              messageId: intent.eventMessageId,
              chatKey: intent.chatKey,
              isolationKey: intent.isolationKey,
              capturedChatLength: intent.capturedChatLength,
              capturedAiFloorCount: intent.capturedAiFloorCount,
            });
            return;
          }
          liveChat = getChatArray_ACU();
          if (stopIfAutoFillRunStale_ACU('materialization_wait')) return;
          resolution = resolveGeneratedAiMessageIndex_ACU({ liveChat, intent });
          retries += 1;
        }

        if (resolution.kind === 'ambiguous') {
          logAutoFillSkip_ACU('ambiguous_generated_ai_message', {
            eventType,
            eventMessageId: intent.eventMessageId,
            messageId: intent.eventMessageId,
            chatKey: intent.chatKey,
            isolationKey: intent.isolationKey,
            capturedChatLength: intent.capturedChatLength,
            capturedAiFloorCount: intent.capturedAiFloorCount,
            liveChatLength: liveChat.length,
            liveAiFloorCount: countAiModelOutputFloors_ACU(liveChat),
            candidateIndexes: resolution.candidates,
          });
          return;
        }
        if (resolution.kind === 'pending_materialization') {
          logAutoFillSkip_ACU('generated_ai_message_not_materialized', {
            eventType,
            eventMessageId: intent.eventMessageId,
            messageId: intent.eventMessageId,
            chatKey: intent.chatKey,
            isolationKey: intent.isolationKey,
            capturedChatLength: intent.capturedChatLength,
            capturedAiFloorCount: intent.capturedAiFloorCount,
            liveChatLength: liveChat.length,
            liveAiFloorCount: countAiModelOutputFloors_ACU(liveChat),
          });
          return;
        }
        if (resolution.kind === 'invalid_intent') {
          logAutoFillSkip_ACU('message_evaluation_skipped', {
            eventType,
            eventMessageId: intent.eventMessageId,
            messageId: intent.eventMessageId,
            chatKey: intent.chatKey,
            isolationKey: intent.isolationKey,
          });
          return;
        }
        resolvedMessageIndex = resolution.messageIndex;
      }

      if (intent?.preSignature) {
        const currentExSignature_ACU = resolveAiFloorSignatureEx_ACU(liveChat);
        const startedExSignature_ACU = intent.preSignature;
        if (
          currentExSignature_ACU.aiFloorCount === startedExSignature_ACU.aiFloorCount
          && currentExSignature_ACU.latestAiMessageId === startedExSignature_ACU.latestAiMessageId
          && currentExSignature_ACU.latestContentHash === startedExSignature_ACU.latestContentHash
        ) {
          logDebug_ACU('[新消息] 配对生成零产出（AI 楼无变化），跳过自动链');
          logAutoFillSkip_ACU('paired_ended_no_new_output', {
            eventType,
            eventMessageId: intent.eventMessageId,
            aiFloorCount: currentExSignature_ACU.aiFloorCount,
          });
          return;
        }
      }

      if (stopIfAutoFillRunStale_ACU('before_evaluate')) return;

      const result = evaluateNewMessageAction_ACU(
          liveChat,
          isAutoUpdatingCard_ACU,
          coreApisAreReady_ACU,
          wasStoppedByUser_ACU,
          settings_ACU.contentOptimizationSettings,
          resolvedMessageIndex,
      );

      logDebug_ACU(`[NewMessage] Evaluation result: action=${result.action}, reason=${result.reason}`);

      if (result.action === 'skip') {
          logDebug_ACU(`ACU: ${result.reason}. Skipping.`);
          logAutoFillSkip_ACU(result.skipReason || 'message_evaluation_skipped', {
              eventType,
              eventMessageId: intent?.eventMessageId,
              messageId: intent?.eventMessageId,
              aiFloorCount: countAiFloors_ACU(liveChat),
              inFlight: isAutoUpdatingCard_ACU,
          });
          return;
      }

      switch (result.action) {
          case 'optimize_parallel':
              if (skipReplace_ACU) {
                logDebug_ACU('[MVU联动] 忽略MVU更新已开启，W5 重跑跳过正文替换，只跑填表');
                if (stopIfAutoFillRunStale_ACU('before_trigger')) break;
                 await triggerAutomaticUpdateIfNeeded_ACU(performanceContext);
                break;
              }
              if (stopIfAutoFillRunStale_ACU('before_parallel')) break;
              logDebug_ACU('[正文优化] 并行模式已启用，正文优化与填表将同时进行...');
              await Promise.all([
                  executeContentOptimization_ACU(result.lastMessageIndex!),
                  triggerAutomaticUpdateIfNeeded_ACU(performanceContext)
              ]);
              break;

          case 'optimize_manual':
              if (skipReplace_ACU) {
                logDebug_ACU('[MVU联动] 忽略MVU更新已开启，跳过正文替换，只跑填表');
                if (stopIfAutoFillRunStale_ACU('before_trigger')) break;
                await triggerAutomaticUpdateIfNeeded_ACU(performanceContext);
                break;
              }
              logDebug_ACU('[正文优化] 手动确认模式：等待用户确认后再填表...');
              if (stopIfAutoFillRunStale_ACU('before_manual_optimize')) break;
              await executeContentOptimization_ACU(result.lastMessageIndex!);
              if (stopIfAutoFillRunStale_ACU('after_manual_optimize')) break;
              await triggerAutomaticUpdateIfNeeded_ACU(performanceContext);
              break;

          case 'optimize_then_update':
              if (skipReplace_ACU) {
                logDebug_ACU('[MVU联动] 忽略MVU更新已开启，W5 重跑跳过正文替换，只跑填表');
                if (stopIfAutoFillRunStale_ACU('before_trigger')) break;
                 await triggerAutomaticUpdateIfNeeded_ACU(performanceContext);
                break;
              }
              if (stopIfAutoFillRunStale_ACU('before_then_update_optimize')) break;
              await executeContentOptimization_ACU(result.lastMessageIndex!);
              if (stopIfAutoFillRunStale_ACU('after_then_update_optimize')) break;
              await triggerAutomaticUpdateIfNeeded_ACU(performanceContext);
              break;

          case 'update_only':
              if (stopIfAutoFillRunStale_ACU('before_trigger')) break;
                 await triggerAutomaticUpdateIfNeeded_ACU(performanceContext);
              break;
      }
      } catch (error) {
        logWarn_ACU('[ACU] new-message pipeline failed:', error);
      } finally {
        performanceSpan.end({ messageCount: getChatArray_ACU()?.length || 0 });
      }
    }, NEW_MESSAGE_DEBOUNCE_DELAY_ACU));
  }
