import { toastr_API_ACU } from '../../shared/host-api';
import { ACU_TOAST_CATEGORY_ACU } from '../../shared/constants';
import { logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import {
  processSummaryVectorIndexBeforeGeneration_ACU,
  resetSummaryVectorIndexRuntimeDedupeState_ACU,
  type SummaryVectorIndexRuntimeOptions_ACU,
  type SummaryVectorIndexRuntimeResult_ACU,
} from '../../service/vector/summary-vector-index-runtime';
import { rebuildCurrentSummaryVectorIndexNow_ACU } from '../../service/vector/summary-vector-index-rebuild-service';
import { isSummaryVectorIndexSourceTextOutdated_ACU, type SummaryVectorIndexArchiveResult_ACU } from '../../service/vector/summary-vector-index-archive-service';
import { getLatestSummaryVectorIndexSnapshotState_ACU } from '../../service/vector/summary-vector-index-state-service';
import { validateSummaryVectorIndexConfig_ACU } from '../../service/vector/vector-memory-config';
import { globalMeta_ACU } from '../../data/repositories/profile-repo';
import { showToastr_ACU } from '../theme/toast';
import { showCustomConfirm_ACU } from '../theme/custom-confirm';
import {
  CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU,
  captureChatActionScope_ACU,
  isChatActionScopeCurrent_ACU,
} from '../../presentation-v2/composables/chat-action-scope';

const SUMMARY_VECTOR_REBUILD_REQUIRED_REASONS_ACU = new Set([
  'legacy_vector_scheme_rebuild_required',
  'embedding_identity_changed_rebuild_required',
]);

const SUMMARY_VECTOR_SCHEME_REBUILD_CONFIRM_ACU = '向量方案已优化，旧的交火索引已失效，需要重建后才能召回。现在重建吗？';

function clearToastElement_ACU($toast: JQuery<HTMLElement> | null) {
  try { if ($toast) toastr_API_ACU?.clear?.($toast); } catch (e) {}
  try { if ($toast && $toast.closest) $toast.closest('.toast').remove(); } catch (e) {}
}

function shouldShowSummaryVectorResultToast_ACU(result: SummaryVectorIndexRuntimeResult_ACU): boolean {
  if (!result || result.skipped) return false;
  return result.success === true && Number(result.injectedCount || 0) > 0;
}

export function shouldRebuildSummaryVectorIndexWithUI_ACU(reason: string | undefined): boolean {
  return SUMMARY_VECTOR_REBUILD_REQUIRED_REASONS_ACU.has(String(reason || ''));
}

export async function rebuildCurrentSummaryVectorIndexWithUI_ACU(): Promise<SummaryVectorIndexArchiveResult_ACU> {
  const $toast = showToastr_ACU('info', '正在重建交火索引快照...', {
    timeOut: 0,
    extendedTimeOut: 0,
    tapToDismiss: false,
    closeButton: false,
    progressBar: false,
    acuToastCategory: ACU_TOAST_CATEGORY_ACU.PLANNING,
  });
  try {
    const result = await rebuildCurrentSummaryVectorIndexNow_ACU();
    if (result.success && !result.skipped) {
      showToastr_ACU(
        'success',
        `交火索引快照重建完成：${result.indexedRowCount || 0} 行，${result.chunkCount || 0} 个 chunks。`,
        { acuToastCategory: ACU_TOAST_CATEGORY_ACU.PLAN_OK },
      );
      return result;
    }
    const reason = result.errors?.length
      ? result.errors.join('；')
      : (result.reason || '无可重建内容');
    showToastr_ACU(result.success ? 'info' : 'error', `交火索引快照未完成：${reason}`);
    return result;
  } catch (error: any) {
    showToastr_ACU('error', `交火索引快照重建失败：${error?.message || '未知错误'}`);
    throw error;
  } finally {
    clearToastElement_ACU($toast);
  }
}

let backgroundSourceTextRebuildInFlight_ACU = false;

export async function rebuildOutdatedSummaryVectorIndexInBackground_ACU(): Promise<boolean> {
  if (backgroundSourceTextRebuildInFlight_ACU) return false;
  if (globalMeta_ACU?.summaryVectorIndexModeGlobal !== true) return false;
  const snapshot = getLatestSummaryVectorIndexSnapshotState_ACU();
  const state = snapshot?.summaryVectorIndexState || null;
  if (!state || !isSummaryVectorIndexSourceTextOutdated_ACU(state)) return false;
  if (!validateSummaryVectorIndexConfig_ACU().valid) {
    logDebug_ACU('[交火模式纪要索引] 发现旧源文本格式索引，但向量配置无效，跳过后台重建。');
    return false;
  }

  backgroundSourceTextRebuildInFlight_ACU = true;
  const rowCount = Array.isArray(state.rows) ? state.rows.filter(row => row?.status !== 'removed').length : 0;
  const $toast = showToastr_ACU('info', `交火索引源文本已升级为"概览 + 纪要正文"，正在后台重建当前聊天的索引（${rowCount} 行）…`, {
    timeOut: 8000,
    acuToastCategory: ACU_TOAST_CATEGORY_ACU.PLANNING,
  });
  try {
    const result = await rebuildCurrentSummaryVectorIndexNow_ACU();
    if (result.success && !result.skipped) {
      showToastr_ACU('success', `交火索引已按新源文本重建：${result.indexedRowCount || 0} 行，${result.chunkCount || 0} 个 chunks。`, '交火索引升级完成', {
        acuToastCategory: ACU_TOAST_CATEGORY_ACU.PLAN_OK,
      });
    } else {
      const reason = result.errors?.length ? result.errors.join('；') : (result.reason || '无可重建内容');
      logDebug_ACU(`[交火模式纪要索引] 旧源文本索引后台重建未完成：${reason}`);
    }
    return true;
  } catch (error) {
    logDebug_ACU(`[交火模式纪要索引] 旧源文本索引后台重建失败，发送时将走自愈重建兜底：${error instanceof Error ? error.message : String(error)}`);
    return true;
  } finally {
    clearToastElement_ACU($toast);
    backgroundSourceTextRebuildInFlight_ACU = false;
  }
}

export const SUMMARY_RECALL_FAILED_STOP_NOTICE_ACU = '交火记忆召回失败，本次生成已停止。请检查向量接口后点「重新生成」重试（会重新召回）。';

export function isSummaryVectorRecallFailure_ACU(result: SummaryVectorIndexRuntimeResult_ACU | null | undefined): boolean {
  return !!result && result.success !== true && result.skipped !== true;
}

function recallFailedAfterRebuild_ACU(reason: string): SummaryVectorIndexRuntimeResult_ACU {
  resetSummaryVectorIndexRuntimeDedupeState_ACU();
  return { success: false, reason };
}

export async function processSummaryVectorIndexBeforeGenerationWithUI_ACU(
  options: SummaryVectorIndexRuntimeOptions_ACU = {},
): Promise<SummaryVectorIndexRuntimeResult_ACU> {
  const toastMsg = `
      <div style="display: flex; align-items: center; justify-content: space-between;">
          <span class="toastr-message" style="margin-right: 10px;">正在召回交火记忆并重排纪要索引，请稍后...</span>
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

  let result: SummaryVectorIndexRuntimeResult_ACU;
  try {
    result = await processSummaryVectorIndexBeforeGeneration_ACU(options);
    if (shouldShowSummaryVectorResultToast_ACU(result)) {
      showToastr_ACU(
        'success',
        `交火记忆召回完成，已覆盖纪要索引 ${result.injectedCount || 0} 条。`,
        '交火召回完成',
        { acuToastCategory: ACU_TOAST_CATEGORY_ACU.PLAN_OK },
      );
    } else {
      logDebug_ACU(`[交火模式纪要索引] UI 包装完成：success=${result?.success === true}, skipped=${result?.skipped === true}, reason=${result?.reason || 'none'}`);
    }
  } finally {
    clearToastElement_ACU($toast);
  }

  if (shouldRebuildSummaryVectorIndexWithUI_ACU(result.reason)) {
    const chatScope = captureChatActionScope_ACU();
    const confirmed = await showCustomConfirm_ACU('交火索引需要重建', SUMMARY_VECTOR_SCHEME_REBUILD_CONFIRM_ACU, { confirmLabel: '重建' });
    if (!confirmed) return result;
    if (!isChatActionScopeCurrent_ACU(chatScope)) {
      showToastr_ACU('warning', CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
      return result;
    }
    let rebuilt = false;
    try {
      const rebuildResult = await rebuildCurrentSummaryVectorIndexWithUI_ACU();
      if (!rebuildResult.success) return recallFailedAfterRebuild_ACU('rebuild_failed');
      rebuilt = !rebuildResult.skipped;
    } catch (error) {
      logWarn_ACU(`[交火模式纪要索引] 失效索引已删除，但普通重建路径执行失败：${error instanceof Error ? error.message : String(error)}`);
      return recallFailedAfterRebuild_ACU('rebuild_failed');
    }
    if (rebuilt) {
      try {
        const retried = await processSummaryVectorIndexBeforeGeneration_ACU({ ...options, bypassDedupe: true });
        logDebug_ACU(`[交火模式纪要索引] 自愈重建后补跑召回：success=${retried.success}, skipped=${retried.skipped === true}, reason=${retried.reason || 'none'}, injected=${retried.injectedCount ?? 0}`);
        if (shouldShowSummaryVectorResultToast_ACU(retried)) {
          showToastr_ACU(
            'success',
            `交火索引已重建并完成召回，已覆盖纪要索引 ${retried.injectedCount || 0} 条。`,
            '交火召回完成',
            { acuToastCategory: ACU_TOAST_CATEGORY_ACU.PLAN_OK },
          );
        }
        return retried;
      } catch (error) {
        logWarn_ACU(`[交火模式纪要索引] 自愈重建后补跑召回失败：${error instanceof Error ? error.message : String(error)}`);
        return recallFailedAfterRebuild_ACU('recall_after_rebuild_failed');
      }
    }
  }
  return result;
}
