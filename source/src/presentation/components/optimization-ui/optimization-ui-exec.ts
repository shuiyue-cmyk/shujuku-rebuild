
import {
  showToastr_ACU
} from '../../theme/toast';
import {
  getChatArray_ACU,
  replaceChatMessage_ACU,
  getOriginalContent_ACU
} from '../../../service/chat/chat-service';
export { replaceChatMessage_ACU, getOriginalContent_ACU } from '../../../service/chat/chat-service';
import {
  CHAT_MESSAGE_TARGET_CHANGED_MESSAGE_ACU,
  captureChatMessageWriteTarget_ACU,
  isChatMessageWriteTargetCurrent_ACU,
  type ChatMessageWriteTarget_ACU
} from '../../../service/chat/chat-message-write-target';
import {
  jQuery_API_ACU
} from '../../dom-utils';

import {
  settings_ACU
} from '../../../service/runtime/state-manager';



import {
  escapeHtml_ACU
} from '../../../shared/html-helpers';
import {
  ensureHostDialogStylesInjected_ACU,
  renderOptimizationReviewDialog_ACU
} from '../../theme/host-dialog';
import {
  logDebug_ACU,
  logError_ACU
} from '../../../shared/utils';
import {
  contentOptimizationAbortRequested_ACU,
  ensureOptimizationNotCancelled_ACU,
  performContentOptimization_ACU,
  trackContentOptimizationAbort_ACU,
  setLastOptimizationBase_ACU,
  shouldSkipDuplicateAutoContentOptimization_ACU,
  recordAutoContentOptimizationProcessed_ACU,
  _set_contentOptimizationAbortRequested_ACU
} from '../../../service/optimization/content-optimization';
import {
  applyContextTagFilters_ACU
} from '../../../service/runtime/helpers-remaining';
import {
  hasActiveDecisionKey_ACU,
  judgeContentForAutoReplace_ACU,
  type DecisionGateOutcome_ACU
} from '../../../service/optimization/decision-gate';

import {
  showOptimizationOverlay_ACU,
  hideOptimizationOverlay_ACU,
  showOptimizationProgressToast_ACU,
  hideOptimizationProgressToast_ACU
} from './optimization-ui-overlay';
import {
  showOptimizationDiffDialogForLoop_ACU,
  showOptimizationResultDialog_ACU,
  showOptimizationResultToast_ACU
} from './optimization-ui-diff';


  export async function reoptimizeMessage_ACU(messageIndex: number) {
    const config = settings_ACU.contentOptimizationSettings || {};
    _set_contentOptimizationAbortRequested_ACU(false);
    
    if (!config.enabled) {
      showToastr_ACU('warning', '正文优化功能未启用');
      return false;
    }
    
    const chat = getChatArray_ACU();
    if (!chat || !chat[messageIndex]) {
      showToastr_ACU('error', '消息不存在');
      return false;
    }
    
    const message = chat[messageIndex];
    
    if (message.is_user) {
      showToastr_ACU('warning', '无法优化用户消息');
      return false;
    }
    
    const originalContent = getOriginalContent_ACU(messageIndex) || message.mes;
    const writeTarget = captureChatMessageWriteTarget_ACU(messageIndex);
    
    if (!originalContent) {
      showToastr_ACU('error', '无法获取消息内容');
      return false;
    }
    
    logDebug_ACU(`[重新优化] 开始重新优化消息 ${messageIndex}，内容长度: ${originalContent.length}`);
    
    if (config.seamlessMode) {
      showOptimizationOverlay_ACU('正在重新优化正文...');
    } else {
      showOptimizationProgressToast_ACU('正在进行正文优化（重新优化）...');
    }
    
    try {
      ensureOptimizationNotCancelled_ACU();
      const result = await performContentOptimization_ACU(originalContent, {
        currentLoop: 1,
        userMessage: ''
      });
      
      hideOptimizationOverlay_ACU();
      hideOptimizationProgressToast_ACU();
      
      if (contentOptimizationAbortRequested_ACU) {
        return false;
      }

      if (!result.success) {
        showToastr_ACU('error', `重新优化失败: ${result.error || '未知错误'}`);
        return false;
      }
      
      if (!result.optimizations || result.optimizations.length === 0) {
        showToastr_ACU('info', '原文已足够好，无需优化');
        return true;
      }
      
      showReoptimizationDialog_ACU(messageIndex, result, originalContent, writeTarget);
      return true;
      
    } catch (error) {
      hideOptimizationOverlay_ACU();
      hideOptimizationProgressToast_ACU();
      if (contentOptimizationAbortRequested_ACU || error?.message === '用户终止正文优化') {
        logDebug_ACU('[重新优化] 用户已取消正文优化');
        return false;
      }
      logError_ACU('[重新优化] 执行出错:', error);
      showToastr_ACU('error', `重新优化失败: ${error.message}`);
      return false;
    } finally {
      hideOptimizationOverlay_ACU();
      hideOptimizationProgressToast_ACU();
      _set_contentOptimizationAbortRequested_ACU(false);
    }
  }
  
  function showReoptimizationDialog_ACU(messageIndex: number, result: any, originalContent: string, writeTarget: ChatMessageWriteTarget_ACU | null) {
    const dialogHtml = renderOptimizationReviewDialog_ACU({
      title: '重新优化结果',
      icon: 'fa-solid fa-rotate-right',
      summaryHtml: escapeHtml_ACU(String(result.summary || '')),
      optimizations: result.optimizations,
      buttons: [
        { id: 'acu-opt-cancel', label: '取消', variant: 'ghost' },
        { id: 'acu-opt-reoptimize', label: '再次优化', variant: 'soft', icon: 'fa-solid fa-rotate-right' },
        { id: 'acu-opt-apply', label: '应用优化', variant: 'primary' },
      ],
    });
    
    ensureHostDialogStylesInjected_ACU();
    jQuery_API_ACU('body').append(dialogHtml);
    
    jQuery_API_ACU('#acu-opt-cancel, #acu-opt-backdrop').on('click', function() {
      jQuery_API_ACU('.acu-optimization-dialog, #acu-opt-backdrop').remove();
    });
    
    jQuery_API_ACU('#acu-opt-reoptimize').on('click', async function() {
      jQuery_API_ACU(this).prop('disabled', true).text('优化中...');
      
      jQuery_API_ACU('.acu-optimization-dialog, #acu-opt-backdrop').remove();
      
      await reoptimizeMessage_ACU(messageIndex);
    });
    
    jQuery_API_ACU('#acu-opt-apply').on('click', async function() {
      jQuery_API_ACU(this).prop('disabled', true).text('应用中...');
      
      const success = await replaceChatMessage_ACU(messageIndex, result.optimizedContent, {
        originalContent: getOriginalContent_ACU(messageIndex) || originalContent,
        expected: writeTarget,
      });

      if (success) {
        jQuery_API_ACU('.acu-optimization-dialog, #acu-opt-backdrop').remove();
        showToastr_ACU('success', '优化已应用');
      } else if (!isChatMessageWriteTargetCurrent_ACU(writeTarget)) {
        jQuery_API_ACU('.acu-optimization-dialog, #acu-opt-backdrop').remove();
        showToastr_ACU('warning', CHAT_MESSAGE_TARGET_CHANGED_MESSAGE_ACU);
      } else {
        jQuery_API_ACU(this).prop('disabled', false).text('应用优化');
        showToastr_ACU('error', '应用失败');
      }
    });
  }
  
  function reportOptimizationWriteBackFailure_ACU(writeTarget: ChatMessageWriteTarget_ACU | null) {
    if (!isChatMessageWriteTargetCurrent_ACU(writeTarget)) {
      showToastr_ACU('warning', CHAT_MESSAGE_TARGET_CHANGED_MESSAGE_ACU);
    } else {
      showToastr_ACU('error', '正文优化结果写回失败，原文未改动，详情见运行日志。');
    }
  }

  function recordAutoProcessedAfterWriteBack_ACU(messageIndex: number, fallbackContent: string) {
    try {
      const liveMessage = getChatArray_ACU()?.[messageIndex];
      const liveContent = typeof liveMessage?.mes === 'string' && liveMessage.mes ? liveMessage.mes : fallbackContent;
      const recorded = recordAutoContentOptimizationProcessed_ACU({
        messageIndex,
        messageId: liveMessage?.message_id ?? null,
        content: liveContent
      });
      if (recorded) {
        logDebug_ACU(`[正文优化] 已登记第 ${messageIndex} 楼的自动替换指纹，用于后续重复触发判重`);
      }
    } catch (error) {
      logDebug_ACU('[正文优化] 登记自动替换已处理记录失败:', error);
    }
  }
  
  async function runDecisionGate_ACU(
    messageIndex: number,
    message: any,
    content: string,
    judgedText: string,
    config: any,
  ): Promise<'continue' | 'skipped' | 'cancelled'> {
    if (config.decisionGate?.enabled !== true || !hasActiveDecisionKey_ACU(config.decisionGate)) return 'continue';
    if (config.seamlessMode) {
      showOptimizationOverlay_ACU('正在判定正文...');
    } else {
      showOptimizationProgressToast_ACU('正在判定正文...');
    }
    const abort = trackContentOptimizationAbort_ACU();
    let outcome: DecisionGateOutcome_ACU;
    try {
      outcome = await judgeContentForAutoReplace_ACU(judgedText, { signal: abort.signal });
    } catch (error: any) {
      outcome = { kind: 'error', message: error?.message || String(error) };
    } finally {
      abort.release();
    }
    let cancelled = abort.signal.aborted;
    try {
      ensureOptimizationNotCancelled_ACU();
    } catch {
      cancelled = true;
    }
    if (cancelled) {
      hideOptimizationOverlay_ACU();
      hideOptimizationProgressToast_ACU();
      logDebug_ACU('[正文优化] 替换前判定期间用户取消，本楼不再处理');
      return 'cancelled';
    }
    if (outcome.kind === 'disabled') return 'continue';
    if (outcome.kind === 'error') {
      logError_ACU('[正文优化] 替换前判定失败，照常替换:', outcome.message);
      showToastr_ACU('warning', `决策判定失败（${outcome.message}），本楼照常替换`);
      return 'continue';
    }
    const goodPercent = Math.round(outcome.goodProbability * 100);
    logDebug_ACU(`[正文优化] 替换前判定：${outcome.choice}（好 ${goodPercent}%，模型 ${outcome.model || '未知'}）→ ${outcome.replace ? '替换' : '不替换'}`);
    if (outcome.replace) return 'continue';

    hideOptimizationOverlay_ACU();
    hideOptimizationProgressToast_ACU();
    recordAutoContentOptimizationProcessed_ACU({ messageIndex, messageId: message.message_id, content });
    showToastr_ACU('info', `决策模型判定本楼「${outcome.choice}」（好 ${goodPercent}%），不替换`);
    return 'skipped';
  }

  export async function executeContentOptimization_ACU(messageIndex: number, options: { onCancelled?: () => void } = {}) {
    const config = settings_ACU.contentOptimizationSettings || {};
    _set_contentOptimizationAbortRequested_ACU(false);
    
    if (!config.enabled) {
      return false;
    }
    
    const chat = getChatArray_ACU();
    if (!chat || !chat[messageIndex]) {
      return false;
    }
    
    const message = chat[messageIndex];
    
    if (message.is_user) {
      return false;
    }
    
    let content = message.mes || '';
    
    if (shouldSkipDuplicateAutoContentOptimization_ACU(message.message_id, content)) {
      logDebug_ACU(`[正文优化] 第 ${messageIndex} 楼内容未变，跳过重复自动替换`);
      return true;
    }
    
    const writeTarget = captureChatMessageWriteTarget_ACU(messageIndex);

    let userMessage = '';
    for (let i = messageIndex - 1; i >= 0; i--) {
      if (chat[i] && chat[i].is_user) {
        userMessage = chat[i].mes || '';
        break;
      }
    }
    
    const extractTags = (config.extractTags || '').trim();
    const extractRules = config.extractRules || [];
    const excludeTags = (config.excludeTags || '').trim();
    const excludeRules = config.excludeRules || [];
    
    let processedContent = applyContextTagFilters_ACU(content, {
      extractTags,
      extractRules,
      excludeTags,
      excludeRules
    });
    
    const minLength = config.minLength || 100;
    if (processedContent.length < minLength) {
      logDebug_ACU(`[正文优化] 处理后正文长度 ${processedContent.length} 小于最小阈值 ${minLength}，跳过优化`);
      return false;
    }
    
    const gate = await runDecisionGate_ACU(messageIndex, message, content, processedContent, config);
    if (gate === 'cancelled') {
      _set_contentOptimizationAbortRequested_ACU(false);
      options.onCancelled?.();
      return false;
    }
    if (gate === 'skipped') return true;

    setLastOptimizationBase_ACU({
      messageIndex,
      messageId: message.message_id,
      baseContent: content
    });
    
    const loopCount = config.loopCount || 1;
    logDebug_ACU(`[正文优化] 开始优化消息 ${messageIndex}，原始长度 ${content.length}，处理后长度 ${processedContent.length}，循环次数: ${loopCount}`);
    
    if (config.seamlessMode) {
      showOptimizationOverlay_ACU(loopCount > 1 ? `正在优化正文 (1/${loopCount})...` : '正在优化正文...');
    } else {
      showOptimizationProgressToast_ACU(loopCount > 1 ? `正在进行正文优化 (1/${loopCount})...` : '正在进行正文优化...');
    }
    
    try {
      ensureOptimizationNotCancelled_ACU();
      if (config.autoApply || config.seamlessMode) {
        let currentContent = content;
        let totalOptimizations: any[] = [];
        let finalOptimizedContent = content;
        
        for (let loop = 1; loop <= loopCount; loop++) {
          ensureOptimizationNotCancelled_ACU();
          logDebug_ACU(`[正文优化] 执行第 ${loop}/${loopCount} 轮优化`);
          
          if (config.seamlessMode && loopCount > 1) {
            showOptimizationOverlay_ACU(`正在优化正文 (${loop}/${loopCount})...`);
          } else if (!config.seamlessMode) {
            showOptimizationProgressToast_ACU(`正在进行正文优化 (${loop}/${loopCount})...`);
          }
          
          const result = await performContentOptimization_ACU(currentContent, {
            currentLoop: loop,
            userMessage: userMessage
          });
          ensureOptimizationNotCancelled_ACU();
          
          if (!result.success) {
            logDebug_ACU(`[正文优化] 第 ${loop} 轮优化失败:`, result.error);
            if (loop === 1) {
              if (config.seamlessMode) {
                hideOptimizationOverlay_ACU();
              } else {
                hideOptimizationProgressToast_ACU();
              }
              return false;
            }
            break;
          }
          
          if (result.optimizedContent === currentContent) {
            logDebug_ACU(`[正文优化] 第 ${loop} 轮没有实际正文变化，放弃写回`);
            if (totalOptimizations.length === 0) {
              if (config.seamlessMode) {
                hideOptimizationOverlay_ACU();
              } else {
                hideOptimizationProgressToast_ACU();
              }
              return false;
            }
            break;
          }

          if (!result.optimizations || result.optimizations.length === 0) {
            logDebug_ACU(`[正文优化] 第 ${loop} 轮无需优化，原文已足够好`);
            if (loop === 1) {
              if (config.seamlessMode) {
                hideOptimizationOverlay_ACU();
              } else {
                hideOptimizationProgressToast_ACU();
              }
              return true;
            }
            break;
          }
          
          totalOptimizations = totalOptimizations.concat(result.optimizations);
          finalOptimizedContent = result.optimizedContent;
          currentContent = result.optimizedContent;
          
          logDebug_ACU(`[正文优化] 第 ${loop} 轮完成，本轮 ${result.optimizations.length} 个优化项，累计 ${totalOptimizations.length} 个`);
        }
        
        if (totalOptimizations.length === 0) {
          logDebug_ACU('[正文优化] 所有轮次均无需优化');
          if (config.seamlessMode) {
            hideOptimizationOverlay_ACU();
          } else {
            hideOptimizationProgressToast_ACU();
          }
          return true;
        }
        
        const writtenBack = await replaceChatMessage_ACU(messageIndex, finalOptimizedContent, { expected: writeTarget });

        if (config.seamlessMode) {
          hideOptimizationOverlay_ACU();
        } else {
          hideOptimizationProgressToast_ACU();
        }
        if (!writtenBack) {
          reportOptimizationWriteBackFailure_ACU(writeTarget);
          return false;
        }
        recordAutoProcessedAfterWriteBack_ACU(messageIndex, finalOptimizedContent);
        
        const doneText = `正文优化完成，共 ${loopCount} 轮优化，累计 ${totalOptimizations.length} 处改进`;
        const resultForReview = {
          optimizations: totalOptimizations,
          summary: `共 ${loopCount} 轮优化，累计 ${totalOptimizations.length} 处改进`,
          optimizedContent: finalOptimizedContent
        };
        if (config.showDiff && !config.seamlessMode) {
          showOptimizationResultDialog_ACU(messageIndex, resultForReview);
        } else if (config.showDiff) {
          showOptimizationResultToast_ACU(messageIndex, resultForReview, doneText);
        } else {
          showToastr_ACU('success', doneText);
        }
        
        return true;
      } else {
        hideOptimizationProgressToast_ACU();
        return await executeContentOptimizationWithConfirm_ACU(messageIndex, content, userMessage, loopCount, writeTarget);
      }
      
    } catch (error) {
      if (contentOptimizationAbortRequested_ACU || error?.message === '用户终止正文优化') {
        logDebug_ACU('[正文优化] 用户已取消正文优化');
        options.onCancelled?.();
        return false;
      }
      logError_ACU('[正文优化] 执行出错:', error);
      if (config.seamlessMode) {
        hideOptimizationOverlay_ACU();
      } else {
        hideOptimizationProgressToast_ACU();
      }
      return false;
    } finally {
      hideOptimizationOverlay_ACU();
      hideOptimizationProgressToast_ACU();
      _set_contentOptimizationAbortRequested_ACU(false);
    }
  }
  
  async function executeContentOptimizationWithConfirm_ACU(messageIndex: number, content: string, userMessage: string, totalLoops: number, writeTarget: ChatMessageWriteTarget_ACU | null, currentLoop = 1, currentContent: string | null = null, totalOptimizations: any[] = []): Promise<boolean> {
    let workingContent = currentContent !== null ? currentContent : content;

    const finishWithConfirmedContent = async (confirmedContent: string, confirmedOptimizations: any[]): Promise<boolean> => {
      if (confirmedOptimizations.length > 0 && confirmedContent !== content) {
        const written = await replaceChatMessage_ACU(messageIndex, confirmedContent, { expected: writeTarget });
        if (written) {
          recordAutoProcessedAfterWriteBack_ACU(messageIndex, confirmedContent);
          showToastr_ACU('success', `正文优化完成，共 ${totalLoops} 轮优化，累计 ${confirmedOptimizations.length} 处改进`);
        } else {
          reportOptimizationWriteBackFailure_ACU(writeTarget);
        }
      } else {
        showToastr_ACU('info', '正文无需优化');
      }
      return true;
    };
    
    logDebug_ACU(`[正文优化-手动确认] 执行第 ${currentLoop}/${totalLoops} 轮优化`);
    
    const result = await performContentOptimization_ACU(workingContent, {
      currentLoop: currentLoop,
      userMessage: userMessage
    });
    
    if (!result.success) {
      logDebug_ACU(`[正文优化-手动确认] 第 ${currentLoop} 轮优化失败:`, result.error);
      if (currentLoop === 1) {
        showToastr_ACU('error', `正文优化失败: ${result.error}`);
        return false;
      }
      return finishWithConfirmedContent(workingContent, totalOptimizations);
    }
    
    if (!result.optimizations || result.optimizations.length === 0) {
      logDebug_ACU(`[正文优化-手动确认] 第 ${currentLoop} 轮无需优化，原文已足够好`);
      if (currentLoop < totalLoops) {
        return await executeContentOptimizationWithConfirm_ACU(messageIndex, content, userMessage, totalLoops, writeTarget, currentLoop + 1, workingContent, totalOptimizations);
      } else {
        return finishWithConfirmedContent(workingContent, totalOptimizations);
      }
    }
    
    const newTotalOptimizations = totalOptimizations.concat(result.optimizations);
    
    return new Promise((resolve) => {
      showOptimizationDiffDialogForLoop_ACU(messageIndex, {
        optimizations: result.optimizations,
        summary: `第 ${currentLoop}/${totalLoops} 轮优化，本轮 ${result.optimizations.length} 处改进`,
        optimizedContent: result.optimizedContent,
        currentLoop: currentLoop,
        totalLoops: totalLoops,
        totalOptimizations: newTotalOptimizations,
        writeTarget
      }, async (action: string) => {
        if (action === 'apply') {
          if (currentLoop < totalLoops) {
            const nextResult = await executeContentOptimizationWithConfirm_ACU(
              messageIndex,
              content,
              userMessage,
              totalLoops,
              writeTarget,
              currentLoop + 1,
              result.optimizedContent,
              newTotalOptimizations
            );
            resolve(nextResult);
          } else {
            recordAutoProcessedAfterWriteBack_ACU(messageIndex, result.optimizedContent);
            showToastr_ACU('success', `正文优化完成，共 ${totalLoops} 轮优化，累计 ${newTotalOptimizations.length} 处改进`);
            resolve(true);
          }
        } else if (action === 'skip') {
          if (currentLoop < totalLoops) {
            const nextResult = await executeContentOptimizationWithConfirm_ACU(
              messageIndex,
              content,
              userMessage,
              totalLoops,
              writeTarget,
              currentLoop + 1,
              workingContent,
              totalOptimizations
            );
            resolve(nextResult);
          } else {
            resolve(await finishWithConfirmedContent(workingContent, totalOptimizations));
          }
        } else {
          resolve(true);
        }
      });
    });
  }
