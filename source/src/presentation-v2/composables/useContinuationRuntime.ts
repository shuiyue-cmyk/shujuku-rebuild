import { computed, getCurrentScope, onScopeDispose, ref } from 'vue';
import { isAgentSessionRunning_ACU, logAgentSession_ACU } from '../../service/continuation/agent/agent-session-log';
import { buildInitialContinuationSettings_ACU, getContinuationRuntime_ACU } from '../../service/continuation/continuation-runtime';
import { CONTINUATION_AGENT_PROMPT_KEYS_ACU, CONTINUATION_RECOVERABLE_STOP_REASONS_ACU, ContinuationValidationError_ACU, type ContinuationEnvelope_ACU, type ContinuationPromptSegment_ACU, type ContinuationSettings_ACU, type ContinuationTask_ACU, type StageOutline_ACU } from '../../service/continuation/model';
import type { ContinuationOrchestratorResult_ACU } from '../../service/continuation/continuation-orchestrator';
import type { ContinuationPreparedTurnInstruction_ACU } from '../../service/continuation/stage-execution-engine';
import { restoreContinuationPromptDefault_ACU, validateContinuationPromptSegments_ACU, type ContinuationPromptKind_ACU } from '../../service/continuation/prompt-template';
import { CONTINUATION_MAX_CONSECUTIVE_PRESSURE_TURNS_MAX_ACU } from '../../service/continuation/defaults';
import { buildDefaultContinuationAgentPrompts_ACU } from '../../service/continuation/agent/agent-defaults';
import { useToastStore } from '../stores/toast-store';
import { currentChatFileIdentifier_ACU } from '../../service/runtime/state-manager';

export const CONTINUATION_MAX_CONSECUTIVE_PRESSURE_TURNS_MAX_UI_ACU = CONTINUATION_MAX_CONSECUTIVE_PRESSURE_TURNS_MAX_ACU;

const CONTINUATION_STOP_REASON_LABELS_ACU: Record<string, string> = {
  manual: '用户手动停止',
  duration_reached: '总时长已用完',
  stage_limit_reached: '自动阶段数已达上限',
  outline_validation_failed: '大纲校验失败',
  internal_ai_retry_exhausted: '内部 AI 重试次数用尽',
  generation_retry_exhausted: '正文生成重试次数用尽',
  host_input_unavailable: '酒馆输入框不可用',
  api_preset_missing: 'API 预设缺失',
  state_invalid: '正文归属失败或状态异常',
  chat_changed: '聊天已切换',
  completed: '任务完成',
};

export interface ContinuationPromptBundle_ACU {
  outlinePrompt: ContinuationPromptSegment_ACU[];
  agentPrompts: ContinuationSettings_ACU['agentPrompts'];
}

type ContinuationActionResult_ACU = ContinuationOrchestratorResult_ACU & { preparedTurn?: ContinuationPreparedTurnInstruction_ACU; retryHostGeneration?: boolean };
type ContinuationRuntimeActionResult_ACU = ContinuationActionResult_ACU | ContinuationEnvelope_ACU;

let stopEpoch = 0;

function errorMessage_ACU(error: unknown): string {
  if (error instanceof ContinuationValidationError_ACU) return error.error.message;
  return error instanceof Error ? error.message : '智能续写操作失败';
}

export function useContinuationRuntime() {
  const toast = useToastStore();
  const runtime = getContinuationRuntime_ACU();
  const envelope = ref<ContinuationEnvelope_ACU | null>(null);
  const fallbackSettings = buildInitialContinuationSettings_ACU();
  const busy = ref(false);
  const originInstruction = ref('');
  let initialization: Promise<void> | null = null;
  let activeAction: Promise<boolean> | null = null;
  const viewChatIdentity = ref(String(currentChatFileIdentifier_ACU || ''));
  let viewEpoch = 0;

  type ViewToken_ACU = { identity: string; epoch: number };
  function currentViewIdentity_ACU(): string {
    return String(currentChatFileIdentifier_ACU || '');
  }
  function captureViewToken_ACU(): ViewToken_ACU {
    return { identity: currentViewIdentity_ACU(), epoch: viewEpoch };
  }
  function isViewCurrent_ACU(token: ViewToken_ACU): boolean {
    return currentViewIdentity_ACU() === token.identity && viewEpoch === token.epoch;
  }
  function acceptEnvelope_ACU(value: ContinuationEnvelope_ACU | null, token: ViewToken_ACU): boolean {
    if (!isViewCurrent_ACU(token)) return false;
    envelope.value = value;
    viewChatIdentity.value = token.identity;
    return true;
  }

  const subscribeStateChanges = (runtime.bridge as { subscribeStateChanges?: (listener: () => void) => () => void }).subscribeStateChanges;
  const unsubscribeStateChanges = typeof subscribeStateChanges === 'function'
    ? subscribeStateChanges.call(runtime.bridge, () => refresh())
    : null;
  if (unsubscribeStateChanges && getCurrentScope()) {
    onScopeDispose(unsubscribeStateChanges);
  }

  const recentErrorToastAtByMessage_ACU = new Map<string, number>();
  const ERROR_TOAST_DEDUPE_WINDOW_MS_ACU = 4000;
  function notifyErrorToast_ACU(text: string, options?: { muteable?: false; action?: { label: string; onClick: () => void | Promise<void> } }): string | null {
    const normalized = String(text || '').trim();
    if (!normalized) return null;
    const now = Date.now();
    const lastAt = recentErrorToastAtByMessage_ACU.get(normalized);
    if (lastAt !== undefined && now - lastAt < ERROR_TOAST_DEDUPE_WINDOW_MS_ACU) return null;
    recentErrorToastAtByMessage_ACU.set(normalized, now);
    if (recentErrorToastAtByMessage_ACU.size > 50) {
      let oldestKey: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, at] of recentErrorToastAtByMessage_ACU) {
        if (at < oldestAt) {
          oldestAt = at;
          oldestKey = key;
        }
      }
      if (oldestKey !== null) recentErrorToastAtByMessage_ACU.delete(oldestKey);
    }
    return toast.error(normalized, { muteable: false, ...options });
  }

  let lastExhaustionNotifiedKey_ACU: string | null = null;
  function exhaustionKeyOf_ACU(current: ContinuationTask_ACU | null): string | null {
    if (!current || current.status !== 'paused' || current.stopReason !== 'generation_retry_exhausted') return null;
    return `${current.taskId}::${current.pendingHostTurn?.identity?.attemptId ?? ''}`;
  }
  function notifyExhaustionOnce_ACU(current: ContinuationTask_ACU | null): void {
    const key = exhaustionKeyOf_ACU(current);
    if (key === null) {
      lastExhaustionNotifiedKey_ACU = null;
      return;
    }
    if (key === lastExhaustionNotifiedKey_ACU) return;
    lastExhaustionNotifiedKey_ACU = key;
    toast.error('正文生成重试次数用尽，进度已保留，可点「继续」再试一次。', {
      muteable: false,
      action: { label: '继续', onClick: () => { void continueTask(); } },
    });
  }

  function refresh(): void {
    const identity = currentViewIdentity_ACU();
    if (identity !== viewChatIdentity.value) {
      viewChatIdentity.value = identity;
      viewEpoch += 1;
    }
    const token = captureViewToken_ACU();
    try {
      const next = runtime.read();
      if (!acceptEnvelope_ACU(next, token)) return;
    } catch (error) {
      if (!isViewCurrent_ACU(token)) return;
      envelope.value = null;
      notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
    }
    notifyExhaustionOnce_ACU(envelope.value?.activeTask ?? null);
  }

  async function initialize(): Promise<void> {
    if (initialization) return initialization;
    busy.value = true;
    const currentInitialization = runtime.initialize()
      .then(() => refresh())
      .catch(error => {
        notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
        refresh();
      })
      .finally(() => {
        busy.value = false;
        if (initialization === currentInitialization) initialization = null;
      });
    initialization = currentInitialization;
    return initialization;
  }

  function run_ACU(action: () => Promise<ContinuationRuntimeActionResult_ACU>, replaceActive = false, suppressErrorToast = false, onError?: (error: unknown) => void): Promise<boolean> {
    if (busy.value && !replaceActive) return Promise.resolve(false);
    const token = captureViewToken_ACU();
    busy.value = true;
    const completion = Promise.resolve()
      .then(action)
      .then(async result => {
      if (!isViewCurrent_ACU(token)) return false;
      if ('retryHostGeneration' in result && result.retryHostGeneration) {
        logAgentSession_ACU({ kind: 'protocol_retry', title: '重发上一轮正文', detail: '上一轮酒馆正文未正常完成，先让酒馆直接重新生成；本次发送的消息会在正文完成后的下一轮由主 Agent 读取。' });
        toast.info('上一轮正文未完成，已让酒馆直接重新生成；你的消息会在下一轮被主 Agent 读取。');
        const sent = await runtime.bridge.retryHostGeneration();
        if (!isViewCurrent_ACU(token)) return false;
        if (!sent) notifyErrorToast_ACU('宿主重新生成不可用，智能续写已暂停。', { muteable: false });
      } else if ('preparedTurn' in result && result.preparedTurn) {
        const sent = await runtime.bridge.send(result.preparedTurn);
        if (!isViewCurrent_ACU(token)) return false;
        if (!sent) notifyErrorToast_ACU('宿主输入不可用，智能续写已暂停。', { muteable: false });
      }
      const nextEnvelope = 'envelope' in result ? result.envelope : result;
      if (!acceptEnvelope_ACU(nextEnvelope, token)) return false;
      refresh();
      return true;
      })
      .catch(error => {
      if (!isViewCurrent_ACU(token)) return false;
      onError?.(error);
      if (suppressErrorToast) {
        refresh();
        return false;
      }
      if (error instanceof ContinuationValidationError_ACU && error.error.code === 'CONTINUATION_INTERNAL_REQUEST_STALE') {
        toast.info(error.error.message);
      } else {
        notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
      }
      refresh();
      return false;
      })
      .finally(() => {
        if (activeAction === completion) {
          busy.value = false;
          activeAction = null;
        }
      });
    activeAction = completion;
    return completion;
  }

  const task = computed(() => envelope.value?.activeTask ?? null);
  const settings = computed(() => envelope.value?.settings ?? fallbackSettings);
  const activeStage = computed(() => task.value?.activeStageId
    ? task.value.stages.find(stage => stage.stageId === task.value?.activeStageId) ?? null
    : null);
  const activeRevision = computed(() => activeStage.value
    ? activeStage.value.revisions.find(revision => revision.revision === activeStage.value?.activeRevision) ?? null
    : null);
  const activeNode = computed(() => activeRevision.value?.outline.nodes[activeStage.value?.activeNodeIndex ?? -1] ?? null);
  const activeTurn = computed(() => activeNode.value?.turns[activeStage.value?.activeTurnIndex ?? -1] ?? null);
  const canContinue = computed(() => !!task.value
    && task.value.status === 'paused'
    && (task.value.stopReason === null || CONTINUATION_RECOVERABLE_STOP_REASONS_ACU.includes(task.value.stopReason))
    && (!activeStage.value || ['running', 'completed'].includes(activeStage.value.status)));
  const isAwaitingHostResult = computed(() => task.value?.status === 'running' && task.value.pendingHostTurn?.status === 'awaiting_generation');
  const statusText = computed(() => {
    const current = task.value;
    if (!current) return '尚未创建任务';
    if (isAwaitingHostResult.value) return '等待宿主正文';
    const parts: string[] = [current.status];
    if (current.stopReason && ['paused', 'completed', 'failed', 'abandoned'].includes(current.status)) {
      parts.push(CONTINUATION_STOP_REASON_LABELS_ACU[current.stopReason] ?? current.stopReason);
    }
    if (current.lastError && ['paused', 'failed'].includes(current.status)) {
      parts.push(`最近错误：${current.lastError.message}`);
    }
    return parts.join(' · ');
  });

  async function createTask(): Promise<void> {
    const created = await run_ACU(() => runtime.orchestrator.createTask({ originInstruction: originInstruction.value }));
    if (task.value) originInstruction.value = '';
    if (created && canContinue.value) await continueTask();
  }

  async function sendAgentMessage(text: string): Promise<boolean> {
    if (!text.trim()) return false;
    const actionBeforeMessage = activeAction;
    const epochAtStart = stopEpoch;
    const viewToken = captureViewToken_ACU();
    try {
      const result = await runtime.orchestrator.sendAgentMessage({ text });
      if (!isViewCurrent_ACU(viewToken)) return true;
      if (!acceptEnvelope_ACU(result.envelope, viewToken)) return true;
      refresh();
      if (result.disposition === 'queued_after_host') {
        toast.info('消息已排队，会在当前正文完成后生效。');
        return true;
      }
      if (result.disposition === 'accepted_without_resume') {
        toast.info(result.detail ?? '消息已接收，当前状态暂不能恢复。');
        return true;
      }
      if (result.disposition !== 'continue_now') {
        notifyErrorToast_ACU('消息已保存，但返回了无法执行的后续动作。', { muteable: false });
        return false;
      }
      if (!isViewCurrent_ACU(viewToken)) return true;
      if (stopEpoch !== epochAtStart) return true;
      let startFailure = '';
      const started = await run_ACU(() => runtime.orchestrator.continueTask(), actionBeforeMessage !== null, true, error => { startFailure = errorMessage_ACU(error); });
      if (!started) {
        const reason = startFailure || task.value?.lastError?.message || (busy.value ? '另一项续写操作正在执行' : '');
        notifyErrorToast_ACU(reason ? `消息已保存，但启动续写失败：${reason}` : '消息已保存，但启动续写失败。', { muteable: false });
      }
      return true;
    } catch (error) {
      if (!isViewCurrent_ACU(viewToken)) return false;
      notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
      refresh();
      return false;
    }
  }

  function continueTask(): Promise<boolean> {
    return run_ACU(() => runtime.orchestrator.continueTask());
  }

  async function repairPendingMaterials(
    modules: readonly import('../../service/continuation/agent/agent-model').AgentWritableModule_ACU[],
  ): Promise<boolean> {
    if (!modules.length) return false;
    let outcome: Awaited<ReturnType<typeof runtime.orchestrator.repairPendingMaterials>> | null = null;
    const completed = await run_ACU(async () => (outcome = await runtime.orchestrator.repairPendingMaterials({ modules })));
    if (completed && outcome) {
      if (outcome.failedModules.length) toast.info(`已保留成功模块；仍待补足：${outcome.failedModules.join('、')}`);
      else toast.success('已完成所选智能续写资料模块的定向补足。');
    }
    return completed;
  }

  async function stopTask(): Promise<void> {
    stopEpoch += 1;
    const token = captureViewToken_ACU();
    if (isAgentSessionRunning_ACU()) {
      logAgentSession_ACU({ kind: 'run_failed', title: '已停止', detail: '用户停止', ok: false });
    }
    try {
      const result = await runtime.orchestrator.stopTask();
      if (isViewCurrent_ACU(token)) acceptEnvelope_ACU(result.envelope, token);
    } catch (error) {
      if (!isViewCurrent_ACU(token)) return;
      notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
    } finally {
      if (isViewCurrent_ACU(token)) {
        try {
          runtime.bridge.stopHostGeneration();
        } catch {
        }
        refresh();
      }
    }
  }

  async function replanRemaining(): Promise<void> {
    await run_ACU(() => runtime.orchestrator.replanRemaining());
  }

  async function replanRemainingWithInstruction(instruction: string): Promise<boolean> {
    return run_ACU(() => runtime.orchestrator.replanRemaining({ instruction }));
  }

  async function retryCurrentTurn(): Promise<void> {
    await run_ACU(() => runtime.orchestrator.retryCurrentTurn());
  }

  async function acceptOutline(outline: StageOutline_ACU): Promise<boolean> {
    const epochAtStart = stopEpoch;
    const accepted = await run_ACU(() => runtime.orchestrator.acceptOutline({ outline }));
    if (accepted && stopEpoch === epochAtStart && canContinue.value) await continueTask();
    return accepted;
  }

  async function abandonAndCreate(newOriginInstruction: string): Promise<boolean> {
    const succeeded = await run_ACU(() => runtime.orchestrator.abandonAndCreate({ originInstruction: newOriginInstruction, confirmAbandon: true }));
    if (succeeded) originInstruction.value = '';
    return succeeded;
  }

  async function saveSettings(settings: ContinuationSettings_ACU): Promise<'saved' | 'busy' | 'failed' | 'stale'> {
    if (busy.value) return 'busy';
    const token = captureViewToken_ACU();
    busy.value = true;
    try {
      const nextEnvelope = await runtime.orchestrator.replaceSettings({ settings });
      if (!acceptEnvelope_ACU(nextEnvelope, token)) return 'stale';
      refresh();
      return 'saved';
    } catch (error) {
      if (!isViewCurrent_ACU(token)) return 'stale';
      if (error instanceof ContinuationValidationError_ACU && error.error.code === 'CONTINUATION_OPERATION_BUSY') return 'busy';
      notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
      refresh();
      return 'failed';
    } finally {
      busy.value = false;
    }
  }

  function restorePromptDefault(settings: ContinuationSettings_ACU, kind: ContinuationPromptKind_ACU): ContinuationSettings_ACU {
    return restoreContinuationPromptDefault_ACU(settings, kind);
  }

  function parsePromptBundle(text: string): ContinuationPromptBundle_ACU {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error('导入文件不是合法的 JSON。');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('提示词 JSON 必须是对象（含 outlinePrompt 与 agentPrompts）。');
    const record = raw as Record<string, unknown>;
    const agentRaw = record.agentPrompts;
    if (!agentRaw || typeof agentRaw !== 'object' || Array.isArray(agentRaw)) throw new Error('提示词 JSON 缺少 agentPrompts 对象。');
    try {
      const outlinePrompt = validateContinuationPromptSegments_ACU(record.outlinePrompt, 'load');
      const agentRecord = agentRaw as Record<string, unknown>;
      const defaults = buildDefaultContinuationAgentPrompts_ACU();
      const agentPrompts = {} as ContinuationSettings_ACU['agentPrompts'];
      for (const key of CONTINUATION_AGENT_PROMPT_KEYS_ACU) {
        agentPrompts[key] = validateContinuationPromptSegments_ACU(agentRecord[key] ?? defaults[key], 'load');
      }
      return { outlinePrompt, agentPrompts };
    } catch (error) {
      throw new Error(`提示词校验失败：${errorMessage_ACU(error)}`);
    }
  }

  async function saveActiveOutline(outline: StageOutline_ACU, base?: { stageId: string; revision: number } | null): Promise<boolean> {
    return run_ACU(() => runtime.orchestrator.replaceActiveOutline(base
      ? { outline, expectedStageId: base.stageId, expectedRevision: base.revision }
      : { outline }));
  }

  async function clearData(): Promise<boolean> {
    if (busy.value) return false;
    const token = captureViewToken_ACU();
    busy.value = true;
    try {
      const result = await runtime.orchestrator.clearContinuationData();
      if (!isViewCurrent_ACU(token) || !acceptEnvelope_ACU(result.envelope, token)) return false;
      refresh();
      toast.success('已清空续写任务、会话记录与本地资料，正文未改动。');
      return true;
    } catch (error) {
      if (!isViewCurrent_ACU(token)) return false;
      notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
      refresh();
      return false;
    } finally {
      busy.value = false;
    }
  }

  return {
    clearData,
    parsePromptBundle,
    restorePromptDefault,
    saveActiveOutline,
    sendAgentMessage,
    activeStage,
    activeNode,
    activeRevision,
    activeTurn,
    abandonAndCreate,
    acceptOutline,
    busy,
    canContinue,
    chatIdentity: viewChatIdentity,
    settingsIdentity: viewChatIdentity,
    createTask,
    continueTask,
    initialize,
    isAwaitingHostResult,
    originInstruction,
    repairPendingMaterials,
    refresh,
    replanRemaining,
    replanRemainingWithInstruction,
    retryCurrentTurn,
    saveSettings,
    statusText,
    settings,
    stopTask,
    task,
  };
}
