import { formatPostCommitWarnings_ACU } from '../../shared/post-commit-warnings';
import { isAiFloor_ACU } from '../../shared/ai-floor';
import { logError_ACU } from '../../shared/utils';
import { getChatArray_ACU, restoreInterruptedManualRefill_ACU } from '../../service/chat/chat-service';
import {
  currentChatFileIdentifier_ACU,
  getCurrentIsolationKey_ACU,
  requestTableFillStop_ACU,
  settings_ACU,
  _set_manualExtraHint_ACU,
  _set_wasStoppedByUser_ACU,
} from '../../service/runtime/state-manager';
import { getCurrentTableDisplayData_ACU, getCurrentWorldbookConfig_ACU, hasRuntimeTableData_ACU } from '../../service/settings/settings-readers';
import { reloadStorageProvider } from '../../service/table/table-storage-strategy';
import { collectV2CheckpointFloorsFromChat_ACU } from '../../service/table/table-history';
import { resolveManualUpdateBatchSize_ACU, resolveManualUpdateContextDepth_ACU } from '../../service/table/manual-update-settings';
import {
  orchestrateManualCatchUp_ACU,
  orchestrateManualUpdate_ACU,
  prepareManualCatchUpPlan_ACU,
  type CardUpdateProgressEvent,
} from '../../service/table/update-orchestrator';
import { readManualRefillSession_ACU } from '../../service/table/manual-refill-session';
import { getSortedSheetKeys_ACU } from '../../service/template/chat-scope';
import { refreshMergedDataAndNotify_ACU } from '../../service/worldbook/pipeline';
import { getCurrentCharPrimaryLorebook_ACU } from '../../service/worldbook/worldbook-service';
import { setFrontendSyncPending } from './snapshot';

export interface CatchUpContextSnapshot {
  chatId: string;
  isolationKey: string;
  runtimeSheetKeys: string[];
  requestedKeys: string[];
}

export interface CatchUpPlanPreviewWave {
  index: number;
  startAiFloor: number;
  endAiFloor: number;
  sheetKeys: string[];
  sheetNames: string[];
}

export interface CatchUpPlanPreview {
  context: CatchUpContextSnapshot;
  targetAiFloor: number;
  waves: CatchUpPlanPreviewWave[];
  planSignature: string;
}

export interface CatchUpOutcome {
  ok: boolean;
  status: 'completed' | 'no_work' | 'stopped' | 'sync_pending' | 'blocked' | 'integrity_failed' | 'progress_metadata_failed' | 'context_changed' | 'error';
  message: string;
  committedDataBuckets: number;
  committedBuckets: number;
}

function captureContext(requestedKeys: string[]): CatchUpContextSnapshot {
  const runtimeKeys = hasRuntimeTableData_ACU()
    ? getSortedSheetKeys_ACU(getCurrentTableDisplayData_ACU() || {})
    : [];
  return {
    chatId: String(currentChatFileIdentifier_ACU || ''),
    isolationKey: String(getCurrentIsolationKey_ACU?.() || ''),
    runtimeSheetKeys: runtimeKeys,
    requestedKeys: requestedKeys.slice(),
  };
}

export function isContextStillCurrent(snapshot: CatchUpContextSnapshot): { ok: boolean; reason?: string } {
  const currentChat = String(currentChatFileIdentifier_ACU || '');
  const currentIso = String(getCurrentIsolationKey_ACU?.() || '');
  if (currentChat !== snapshot.chatId || currentIso !== snapshot.isolationKey) {
    return { ok: false, reason: '聊天已切换，这次操作已取消，请重新确认目标。' };
  }
  if (!hasRuntimeTableData_ACU()) {
    return { ok: false, reason: '表格运行时已变化，无法继续执行。' };
  }
  const currentKeys = getSortedSheetKeys_ACU(getCurrentTableDisplayData_ACU() || {});
  if (currentKeys.length !== snapshot.runtimeSheetKeys.length) {
    return { ok: false, reason: '表格结构在确认期间发生变化，请重新预览范围。' };
  }
  const expected = new Set(snapshot.runtimeSheetKeys);
  if (!currentKeys.every((key) => expected.has(key))) {
    return { ok: false, reason: '表格集合在确认期间发生变化，请重新预览范围。' };
  }
  if (!snapshot.requestedKeys.every((key) => expected.has(key))) {
    return { ok: false, reason: '所选表格已失效，请重新选择。' };
  }
  return { ok: true };
}

function formatCommittedMessage(result: { committedBucketCount?: number; committedDataBucketCount?: number }, completed: boolean): string {
  const committed = result.committedBucketCount || 0;
  const data = result.committedDataBucketCount || 0;
  const progressOnly = committed > data ? `（另有 ${committed - data} 段只记了进度）` : '';
  if (data === 0 && committed > 0) {
    return completed ? `没有写入新内容（只记了 ${committed} 段进度）` : '没有写入新内容（只记了进度）';
  }
  if (data === 0) return completed ? '没有写入表格内容' : '没有写入任何内容';
  return completed ? `共写入 ${data} 段${progressOnly}` : `已写好的 ${data} 段已保留${progressOnly}`;
}

export function formatProgressEvent(event: CardUpdateProgressEvent): string {
  const prefix = event.currentBatch && event.totalBatches ? `批次 ${event.currentBatch}/${event.totalBatches} · ` : '';
  if (event.message) return `${prefix}${event.message}`;
  switch (event.phase) {
    case 'preparing': return `${prefix}准备上下文`;
    case 'calling_ai': return `${prefix}调用模型${event.attempt ? `（第 ${event.attempt}/${event.maxRetries || '?'} 次）` : ''}`;
    case 'parsing': return `${prefix}解析表格变更`;
    case 'saving': return `${prefix}保存结果`;
    case 'retry': return `${prefix}重试中`;
    case 'chunk_done': return `${prefix}分块完成`;
    case 'complete': return `${prefix}完成`;
    case 'error': return `${prefix}出错`;
    default: return `${prefix}处理中`;
  }
}

export async function previewCatchUpPlan(selectedKeys: string[]): Promise<{ ok: true; preview: CatchUpPlanPreview } | { ok: false; error: string }> {
  if (!selectedKeys.length) return { ok: false, error: '请至少选择一张表格。' };
  if (!hasRuntimeTableData_ACU()) return { ok: false, error: '当前聊天的表格还没有准备好，暂时不能追平。' };

  const context = captureContext(selectedKeys);
  const validSet = new Set(context.runtimeSheetKeys);
  if (selectedKeys.some((k) => !validSet.has(k))) {
    return { ok: false, error: '所选表格已不在当前聊天中，请刷新后重试。' };
  }

  const planning = await prepareManualCatchUpPlan_ACU(context.requestedKeys);
  const check = isContextStillCurrent(context);
  if (!check.ok) return { ok: false, error: check.reason || '聊天已切换，请重试。' };
  if (!planning.success || !planning.plan) {
    return { ok: false, error: planning.error || '无法生成追平计划。' };
  }

  const displayData = getCurrentTableDisplayData_ACU() || {};
  const waves: CatchUpPlanPreviewWave[] = planning.plan.waves.map((wave, index) => ({
    index: index + 1,
    startAiFloor: wave.startAiFloor,
    endAiFloor: wave.endAiFloor,
    sheetKeys: wave.sheetKeys.slice(),
    sheetNames: wave.sheetKeys.map((k) => String(displayData[k]?.name || k)),
  }));

  return {
    ok: true,
    preview: {
      context,
      targetAiFloor: planning.plan.targetAiFloor,
      waves,
      planSignature: planning.plan.planSignature,
    },
  };
}

export async function executeCatchUp(
  preview: CatchUpPlanPreview,
  options: {
    abortController: AbortController;
    onProgress?: (text: string) => void;
  },
): Promise<CatchUpOutcome> {
  const check = isContextStillCurrent(preview.context);
  if (!check.ok) {
    return { ok: false, status: 'context_changed', message: check.reason || '上下文已变更。', committedDataBuckets: 0, committedBuckets: 0 };
  }

  options.onProgress?.('正在核对表格状态并开始追平…');
  try {
    const result = await orchestrateManualCatchUp_ACU(
      preview.context.requestedKeys,
      refreshMergedDataAndNotify_ACU,
      {
        abortController: options.abortController,
        onProgress: (event) => {
          if (!options.abortController.signal.aborted) {
            options.onProgress?.(formatProgressEvent(event));
          }
        },
        executionSnapshot: {
          sheetKeys: preview.context.runtimeSheetKeys,
          chatIdentity: preview.context.chatId,
          isolationKey: preview.context.isolationKey,
        },
      },
    );

    const committedData = result.committedDataBucketCount || 0;
    const committed = result.committedBucketCount || 0;

    if (result.error) {
      logError_ACU(`[新前端追平] ${result.outcome || 'failed'}: ${result.error}`);
    }

    if (result.outcome === 'sync_pending') {
      const detail = result.error || '数据已保存，但世界书同步尚未完成。';
      setFrontendSyncPending(detail);
      return { ok: false, status: 'sync_pending', message: detail, committedDataBuckets: committedData, committedBuckets: committed };
    }
    setFrontendSyncPending(null);
    if (result.outcome === 'no_work') {
      return { ok: true, status: 'no_work', message: '所选表都已经是最新的，无需补填。', committedDataBuckets: 0, committedBuckets: 0 };
    }
    if (result.outcome === 'progress_metadata_failed') {
      return { ok: false, status: 'progress_metadata_failed', message: '表格内容已写入，但进度记录没保存成功；下次追平会自动补记进度。', committedDataBuckets: committedData, committedBuckets: committed };
    }
    if (result.outcome === 'integrity_failed') {
      return { ok: false, status: 'integrity_failed', message: '写入后检测到数据不一致，已恢复为上次保存的状态。', committedDataBuckets: committedData, committedBuckets: committed };
    }
    if (result.outcome === 'blocked') {
      return { ok: false, status: 'blocked', message: '为了避免覆盖已有数据，追平在开始前已停止。', committedDataBuckets: committedData, committedBuckets: committed };
    }
    if (result.outcome === 'stopped' || options.abortController.signal.aborted) {
      return { ok: false, status: 'stopped', message: `追平已停止；${formatCommittedMessage(result, false)}。`, committedDataBuckets: committedData, committedBuckets: committed };
    }
    if (result.success) {
      const warnings = formatPostCommitWarnings_ACU(result.postCommitWarnings);
      return {
        ok: true,
        status: 'completed',
        message: `追平完成，${formatCommittedMessage(result, true)}。${warnings ? ` ${warnings}` : ''}`,
        committedDataBuckets: committedData,
        committedBuckets: committed,
      };
    }
    return { ok: false, status: 'error', message: result.error || '追平没有完成，请稍后重试。', committedDataBuckets: committedData, committedBuckets: committed };
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
      committedDataBuckets: 0,
      committedBuckets: 0,
    };
  }
}

export async function retrySyncOnly(): Promise<{ ok: boolean; message: string }> {
  try {
    const result = await refreshMergedDataAndNotify_ACU();
    if (result.degraded) {
      setFrontendSyncPending('世界书同步仍未完成，请稍后再次重试。');
      return { ok: false, message: '世界书同步仍未完成，数据仍已安全保存。' };
    }
    setFrontendSyncPending(null);
    return { ok: true, message: '世界书同步已完成，未再次调用模型。' };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    setFrontendSyncPending(msg);
    return { ok: false, message: `同步仍未完成：${msg}` };
  }
}

export async function resumeInterruptedTask(
  runId: string,
  onProgress?: (text: string) => void,
): Promise<{ ok: boolean; message: string }> {
  const chatId = String(currentChatFileIdentifier_ACU || '');
  const iso = String(getCurrentIsolationKey_ACU?.() || '');
  const session = readManualRefillSession_ACU(getChatArray_ACU(), chatId, iso);
  if (!session || session.runId !== runId) {
    return { ok: false, message: '未找到可继续的未完成任务，可能已切换聊天。' };
  }
  const context = captureContext(session.sheetKeys);
  _set_wasStoppedByUser_ACU(false);
  try {
    const result = await orchestrateManualUpdate_ACU(
      session.sheetKeys,
      async () => { await refreshMergedDataAndNotify_ACU(); },
      {
        clearBeforeUpdate: true,
        resumeRunId: runId,
        onProgress: (event) => onProgress?.(formatProgressEvent(event)),
        executionSnapshot: {
          sheetKeys: context.runtimeSheetKeys,
          chatIdentity: context.chatId,
          isolationKey: context.isolationKey,
        },
      },
    );
    return {
      ok: result.success,
      message: result.success ? '未完成任务已继续完成。' : (result.error || '继续任务失败。'),
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function stopActiveRefill(): void {
  requestTableFillStop_ACU();
}

export async function restoreInterruptedTask(runId: string): Promise<{ ok: boolean; message: string }> {
  const chatId = String(currentChatFileIdentifier_ACU || '');
  const iso = String(getCurrentIsolationKey_ACU?.() || '');
  try {
    await restoreInterruptedManualRefill_ACU(chatId, iso, runId);
    const reload = await reloadStorageProvider();
    if (!reload?.ok) {
      return { ok: true, message: '旧表数据已恢复并保存；重新打开聊天即可看到最新内容。' };
    }
    await refreshMergedDataAndNotify_ACU();
    return { ok: true, message: '已恢复重填前的表格内容。' };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export interface ManualRefillPreview {
  context: CatchUpContextSnapshot;
  rangeLabel: string;
  checkpointRisk: string;
  injectionTargetLabel: string;
  contextDepth: number;
  batchSize: number;
}

export async function previewManualRefill(selectedKeys: string[], contextDepthOverride?: number): Promise<{ ok: true; preview: ManualRefillPreview } | { ok: false; error: string }> {
  if (!selectedKeys.length) return { ok: false, error: '请至少选择一张需要重填的表格。' };
  if (!hasRuntimeTableData_ACU()) return { ok: false, error: '当前聊天表格尚未就绪，不能执行重填。' };
  const context = captureContext(selectedKeys);
  const validSet = new Set(context.runtimeSheetKeys);
  if (selectedKeys.some((k) => !validSet.has(k))) {
    return { ok: false, error: '所选表格已不在当前聊天中。' };
  }
  const depth = contextDepthOverride !== undefined
    ? Math.max(0, Math.floor(Number(contextDepthOverride) || 0))
    : resolveManualUpdateContextDepth_ACU();
  const batchSize = resolveManualUpdateBatchSize_ACU();
  const chat = getChatArray_ACU();
  const aiItems = (Array.isArray(chat) ? chat : [])
    .map((msg: any, index: number) => (isAiFloor_ACU(msg) ? { index, aiFloor: 0 } : null))
    .filter((item): item is { index: number; aiFloor: number } => item !== null);
  aiItems.forEach((item, idx) => { item.aiFloor = idx + 1; });
  const skip = Math.max(0, Math.floor(Number(settings_ACU?.skipUpdateFloors) || 0));
  const effective = skip > 0 ? aiItems.slice(0, -skip) : aiItems.slice();
  const selectedFloors = depth > 0 ? effective.slice(-depth) : effective;
  const rangeLabel = selectedFloors.length
    ? (selectedFloors[0].aiFloor === selectedFloors[selectedFloors.length - 1].aiFloor
      ? `第 ${selectedFloors[0].aiFloor} 条 AI 回复`
      : `第 ${selectedFloors[0].aiFloor}~${selectedFloors[selectedFloors.length - 1].aiFloor} 条 AI 回复`)
    : '暂无可重填的 AI 回复';

  const checkpoints = (() => {
    try { return collectV2CheckpointFloorsFromChat_ACU(chat, context.isolationKey); } catch { return []; }
  })();
  const coveredSet = new Set(selectedFloors.map((i) => i.index));
  const coveredAll = checkpoints.length > 0 && checkpoints.every((cp) => coveredSet.has(cp.messageIndex));
  const checkpointRisk = coveredAll
    ? `危险：本次重填会覆盖当前聊天里的全部存档点（${checkpoints.map((cp) => `第 ${cp.aiFloor} 条`).join('、')}）。`
    : '';

  const target = String(getCurrentWorldbookConfig_ACU()?.injectionTarget || '').trim() || 'character';
  let injectionTargetLabel = target;
  if (target === 'character') {
    try {
      const primary = await getCurrentCharPrimaryLorebook_ACU();
      injectionTargetLabel = primary ? `角色卡绑定世界书 · ${primary}` : '角色卡绑定世界书';
    } catch {
      injectionTargetLabel = '角色卡绑定世界书';
    }
  }
  const check = isContextStillCurrent(context);
  if (!check.ok) return { ok: false, error: check.reason || '聊天已切换。' };
  return {
    ok: true,
    preview: { context, rangeLabel, checkpointRisk, injectionTargetLabel, contextDepth: depth, batchSize },
  };
}

export async function executeManualRefill(
  preview: ManualRefillPreview,
  options: { extraHint?: string; onProgress?: (text: string) => void },
): Promise<{ ok: boolean; message: string }> {
  const check = isContextStillCurrent(preview.context);
  if (!check.ok) return { ok: false, message: check.reason || '聊天已切换，已取消重填。' };
  _set_wasStoppedByUser_ACU(false);
  const hint = String(options.extraHint || '').trim();
  if (hint) _set_manualExtraHint_ACU(`以下为用户的额外填表要求,请严格遵守:\n${hint}`);
  try {
    const result = await orchestrateManualUpdate_ACU(
      preview.context.requestedKeys,
      async () => { await refreshMergedDataAndNotify_ACU(); },
      {
        clearBeforeUpdate: true,
        onProgress: (event) => options.onProgress?.(formatProgressEvent(event)),
        executionSnapshot: {
          sheetKeys: preview.context.runtimeSheetKeys,
          chatIdentity: preview.context.chatId,
          isolationKey: preview.context.isolationKey,
        },
      },
    );
    const warnings = formatPostCommitWarnings_ACU(result.postCommitWarnings);
    const rollbackNote = result.rolledBackCleanup ? '（本次未写入新数据，已回滚清理。）' : '';
    return {
      ok: result.success,
      message: result.success
        ? `${result.rolledBackCleanup ? '手动重填未写入新数据，已回滚清理。' : '手动重填完成。'}${warnings ? ` ${warnings}` : ''}`
        : `${result.error || '手动重填失败。'}${rollbackNote}`,
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
