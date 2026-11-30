
import {
  showHostSurfaceToast_ACU,
  showToastr_ACU
} from '../../theme/toast';
import {
  jQuery_API_ACU
} from '../../dom-utils';



import {
  escapeHtml_ACU
} from '../../../shared/html-helpers';
import {
  ensureHostDialogStylesInjected_ACU,
  renderOptimizationReviewDialog_ACU
} from '../../theme/host-dialog';
import {
  logDebug_ACU
} from '../../../shared/utils';

import {
  CHAT_MESSAGE_TARGET_CHANGED_MESSAGE_ACU,
  captureChatMessageWriteTarget_ACU,
  isChatMessageWriteTargetCurrent_ACU,
  type ChatMessageWriteTarget_ACU
} from '../../../service/chat/chat-message-write-target';
import {
  getChatArray_ACU
} from '../../../data/gateways/chat-gateway';
import {
  currentChatFileIdentifier_ACU
} from '../../../service/runtime/state-manager';

import {
  getOriginalContent_ACU,
  reoptimizeMessage_ACU,
  replaceChatMessage_ACU
} from './optimization-ui-exec';

  export function showOptimizationDiffDialogForLoop_ACU(messageIndex: number, result: any, callback: Function) {
    const isLastLoop = result.currentLoop >= result.totalLoops;
    const applyButtonText = isLastLoop ? '应用并完成' : '应用并继续';
    const originalContent = getOriginalContent_ACU(messageIndex) || result.optimizedContent;
    
    const dialogHtml = renderOptimizationReviewDialog_ACU({
      title: '正文替换建议',
      summaryHtml: escapeHtml_ACU(String(result.summary || '')),
      meta: result.totalLoops > 1 ? `第 ${result.currentLoop}/${result.totalLoops} 轮` : undefined,
      optimizations: result.optimizations,
      buttons: [
        { id: 'acu-opt-cancel', label: '取消优化', variant: 'ghost' },
        ...(!isLastLoop ? [{ id: 'acu-opt-skip', label: '跳过本轮', variant: 'ghost' as const }] : []),
        { id: 'acu-opt-reoptimize', label: '重新优化', variant: 'soft', icon: 'fa-solid fa-rotate-right' },
        { id: 'acu-opt-apply', label: applyButtonText, variant: 'primary' },
      ],
    });
    
    ensureHostDialogStylesInjected_ACU();
    jQuery_API_ACU('body').append(dialogHtml);
    
    jQuery_API_ACU('#acu-opt-cancel, #acu-opt-backdrop').on('click', function() {
      jQuery_API_ACU('.acu-optimization-dialog, #acu-opt-backdrop').remove();
      callback('cancel');
    });
    
    jQuery_API_ACU('#acu-opt-skip').on('click', function() {
      jQuery_API_ACU('.acu-optimization-dialog, #acu-opt-backdrop').remove();
      callback('skip');
    });
    
    jQuery_API_ACU('#acu-opt-reoptimize').on('click', async function() {
      jQuery_API_ACU(this).prop('disabled', true).text('优化中...');
      
      jQuery_API_ACU('.acu-optimization-dialog, #acu-opt-backdrop').remove();
      
      const originalContent = getOriginalContent_ACU(messageIndex) || result.optimizedContent;
      
      logDebug_ACU(`[正文优化] 用户点击重新优化，messageIndex=${messageIndex}`);
      
      await reoptimizeMessage_ACU(messageIndex);
      
      callback('cancel');
    });
    
    jQuery_API_ACU('#acu-opt-apply').on('click', async function() {
      jQuery_API_ACU(this).prop('disabled', true).text('处理中...');
      
      logDebug_ACU(`[正文优化] 用户点击应用，isLastLoop=${isLastLoop}, messageIndex=${messageIndex}`);
      logDebug_ACU(`[正文优化] optimizedContent长度: ${result.optimizedContent?.length || 0}`);
      
      if (isLastLoop) {
        logDebug_ACU(`[正文优化] 准备调用 replaceChatMessage_ACU...`);
        const success = await replaceChatMessage_ACU(messageIndex, result.optimizedContent, {
          originalContent: getOriginalContent_ACU(messageIndex) || originalContent,
          expected: result.writeTarget,
        });
        logDebug_ACU(`[正文优化] replaceChatMessage_ACU 返回: ${success}`);
        if (!success && result.writeTarget !== undefined && !isChatMessageWriteTargetCurrent_ACU(result.writeTarget)) {
          jQuery_API_ACU('.acu-optimization-dialog, #acu-opt-backdrop').remove();
          showToastr_ACU('warning', CHAT_MESSAGE_TARGET_CHANGED_MESSAGE_ACU);
          callback('cancel');
          return;
        }
        if (!success) {
          jQuery_API_ACU(this).prop('disabled', false).text(applyButtonText);
          showToastr_ACU('error', '应用失败');
          return;
        }
      } else {
        logDebug_ACU(`[正文优化] 非最后一轮，跳过应用，直接回调`);
      }
      
      jQuery_API_ACU('.acu-optimization-dialog, #acu-opt-backdrop').remove();
      callback('apply');
    });
  }
  
  export function showOptimizationResultDialog_ACU(messageIndex: number, result: any, writeTarget?: ChatMessageWriteTarget_ACU) {
    const optimizations = Array.isArray(result?.optimizations) ? result.optimizations : [];
    const dialogHtml = renderOptimizationReviewDialog_ACU({
      title: '正文替换完成',
      icon: 'fa-solid fa-circle-check',
      summaryHtml: `共 ${optimizations.length} 处改进${result?.summary ? `，${escapeHtml_ACU(String(result.summary))}` : ''}`,
      optimizations,
      buttons: [
        { id: 'acu-opt-result-reoptimize', label: '重新优化', variant: 'soft', icon: 'fa-solid fa-rotate-right' },
        { id: 'acu-opt-result-close', label: '关闭', variant: 'primary' },
      ],
    });

    jQuery_API_ACU('.acu-optimization-dialog, #acu-opt-backdrop').remove();
    ensureHostDialogStylesInjected_ACU();
    jQuery_API_ACU('body').append(dialogHtml);

    jQuery_API_ACU('#acu-opt-result-close, #acu-opt-backdrop').on('click', function() {
      jQuery_API_ACU('.acu-optimization-dialog, #acu-opt-backdrop').remove();
    });

    jQuery_API_ACU('#acu-opt-result-reoptimize').on('click', async function() {
      let targetIndex = messageIndex;
      if (writeTarget) {
        targetIndex = relocateResultDialogTargetIndex_ACU(writeTarget);
        if (targetIndex < 0) {
          jQuery_API_ACU('.acu-optimization-dialog, #acu-opt-backdrop').remove();
          showToastr_ACU('warning', OPTIMIZATION_RESULT_TARGET_CHANGED_MESSAGE_ACU);
          return;
        }
      }
      jQuery_API_ACU(this).prop('disabled', true).text('优化中...');
      jQuery_API_ACU('.acu-optimization-dialog, #acu-opt-backdrop').remove();
      logDebug_ACU(`[正文优化] 结果对话框点击重新优化，messageIndex=${targetIndex}`);
      await reoptimizeMessage_ACU(targetIndex);
    });
  }

  export const OPTIMIZATION_RESULT_TARGET_CHANGED_MESSAGE_ACU = '楼层已变化（被删除或已切换聊天），本次「重新优化」已取消。';

  function relocateResultDialogTargetIndex_ACU(target: ChatMessageWriteTarget_ACU): number {
    if (String(currentChatFileIdentifier_ACU || '') !== target.chatIdentity) return -1;
    const chat = getChatArray_ACU();
    if (!Array.isArray(chat)) return -1;
    if (target.messageId != null) {
      return chat.findIndex((message: any) => !!message && message.message_id === target.messageId);
    }
    const at = chat[target.messageIndex];
    return at && at === target.message ? target.messageIndex : -1;
  }

  export function showOptimizationResultToast_ACU(messageIndex: number, result: any, text: string) {
    const writeTarget = captureChatMessageWriteTarget_ACU(messageIndex);
    if (!writeTarget) {
      showToastr_ACU('success', text);
      return;
    }
    showHostSurfaceToast_ACU({
      kind: 'success',
      text,
      action: {
        label: '查看对比',
        onClick: () => showOptimizationResultDialog_ACU(messageIndex, result, writeTarget),
      },
    });
  }

