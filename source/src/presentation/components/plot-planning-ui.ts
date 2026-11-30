import { showToastr_ACU } from '../theme/toast';
import { toastr_API_ACU } from '../../shared/host-api';
import { abortController_ACU, _set_isProcessing_Plot_ACU } from '../../service/runtime/state-manager';
import { ACU_TOAST_CATEGORY_ACU } from '../../shared/constants';
import { runOptimizationLogic_ACU } from '../../service/runtime/helpers-remaining';
import { logDebug_ACU, logWarn_ACU } from '../../shared/utils';

const PLOT_FAILED_STOP_SUFFIX_ACU = '本次发送已停止，可重新发送或点「重新生成」重试（会重新规划）。';
const PLOT_NON_FAILURE_ERROR_TYPES_ACU = new Set(['no_tasks', 'scope_changed']);

export async function runOptimizationLogicWithUI_ACU(userMessage: any, options: any = {}) {
  let manuallyAborted = false;
  const toastMsg = `
      <div style="display: flex; align-items: center; justify-content: space-between;">
          <span class="toastr-message" style="margin-right: 10px;">正在读取过往的记忆并分析，请稍后...</span>
          <button class="qrf-abort-btn">终止</button>
      </div>
  `;

  const $toast = showToastr_ACU('info', toastMsg, {
    timeOut: 0,
    extendedTimeOut: 0,
    escapeHtml: false,
    tapToDismiss: false,
    closeButton: false,
    progressBar: false,
    toastClass: 'toast acu-toast acu-toast--info',
    acuToastCategory: ACU_TOAST_CATEGORY_ACU.PLANNING,
  });

  setTimeout(() => {
    const $abortBtn = ($toast && $toast.find) ? $toast.find('.qrf-abort-btn') : null;
    if ($abortBtn && $abortBtn.length > 0) {
      $abortBtn.off('click').on('click', function(e) {
        e.preventDefault();
        e.stopPropagation();
        manuallyAborted = true;
        logDebug_ACU('[剧情推进] 用户点击了中止按钮。');

        if (abortController_ACU) {
          abortController_ACU.abort();
          logDebug_ACU('[剧情推进] 用户手动中止了规划任务。');
        }

        try {
          if ($toast) toastr_API_ACU.clear($toast);
        } catch (e) {}
        try {
          if ($toast && $toast.closest) $toast.closest('.toast').remove();
        } catch (e) {}
        _set_isProcessing_Plot_ACU(false);

        setTimeout(() => {
          showToastr_ACU('info', '规划任务已被用户中止。', { acuToastCategory: ACU_TOAST_CATEGORY_ACU.PLANNING });
        }, 500);
      });
      logDebug_ACU('[剧情推进] 中止按钮事件已绑定。');
    } else {
      logWarn_ACU('[剧情推进] 未找到中止按钮元素。');
    }
  }, 200);

  let result: Awaited<ReturnType<typeof runOptimizationLogic_ACU>>;
  try {
    result = await runOptimizationLogic_ACU(userMessage, {
      ...options,
      reportWarning: (text: string) => showToastr_ACU('warning', text, '剧情推进'),
    });
  } catch {
    try { if ($toast) toastr_API_ACU.clear($toast); } catch (e) {}
    if (manuallyAborted) return { aborted: true, manual: true, restoreText: String(userMessage || '') };
    showToastr_ACU('error', `剧情任务处理异常，${PLOT_FAILED_STOP_SUFFIX_ACU}`, '规划失败', {
      acuToastCategory: ACU_TOAST_CATEGORY_ACU.ERROR,
    });
    return { blocked: true, reason: 'processing_error' };
  }

  try { if ($toast) toastr_API_ACU.clear($toast); } catch (e) {}

  if (manuallyAborted) return { aborted: true, manual: true, restoreText: String(userMessage || '') };
  if (!result) {
    return { skipped: true, reason: 'no_result' };
  }

  if (result.skipped) {
    return { skipped: true, reason: result.reason };
  }

  if (result.aborted) {
    return { aborted: true, manual: result.manual, restoreText: result.restoreText };
  }

  if (!result.success) {
    const errorMsg = result.errorMessage || '剧情任务未返回结果。';
    if (result.apiRetriesExhausted === true) {
      showToastr_ACU('error', errorMsg, '规划失败', {
        acuToastCategory: ACU_TOAST_CATEGORY_ACU.ERROR,
      });
      return { apiRetriesExhausted: true };
    }
    if (PLOT_NON_FAILURE_ERROR_TYPES_ACU.has(String(result.errorType || ''))) {
      showToastr_ACU('warning', errorMsg, '剧情推进');
      return { skipped: true, reason: result.errorType || 'no_result' };
    }
    showToastr_ACU('error', `${errorMsg}${PLOT_FAILED_STOP_SUFFIX_ACU}`, '规划失败', {
      acuToastCategory: ACU_TOAST_CATEGORY_ACU.ERROR,
    });
    return { blocked: true, reason: result.errorType || 'no_result' };
  }

  if (result.aggregatedTagNames && result.aggregatedTagNames.length > 0) {
    showToastr_ACU('info', `已成功聚合 [${result.aggregatedTagNames.join(', ')}] 标签内容并注入。`, '标签摘取');
  }

  if (result.hasPartialFailure) {
    showToastr_ACU(
      'warning',
      `剧情规划完成，${result.successCount}/${result.enabledTaskCount} 个任务成功。`,
      '部分成功',
      { acuToastCategory: ACU_TOAST_CATEGORY_ACU.PLAN_OK },
    );
  } else {
    showToastr_ACU(
      'success',
      `剧情规划成功，共完成 ${result.successCount} 个任务。`,
      '规划成功',
      { acuToastCategory: ACU_TOAST_CATEGORY_ACU.PLAN_OK },
    );
  }

  return result.finalMessage;
}
